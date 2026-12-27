// Parley proxy — frontend settings store.
//
// PWA settings (theme, hotkeys, voice phrases, send-word, etc.) used
// to live in browser localStorage, hardcoded defaults in
// src/settings.ts. Now they live in `parley.config.yaml` under a
// `frontend:` section, written via POST /api/parley/config/{key}
// and read via GET /api/parley/config.
//
// Categories below match the Settings pane's groups so the yaml
// stays human-readable. The wire shape, on the other hand, is FLAT
// `{key: value}` — every PWA consumer references settings.get('key')
// without knowing the category. Which settings exist, their category,
// default and type come from the shared table src/settingsSchema.ts.
//
// Per-device settings (mic device, local TTS voice) stay in browser
// localStorage — their values can't be deployment-defaults.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import YAML from 'yaml';
import { readEnv } from '../env.mjs';
import { frontendSettingsTable, isValidStored, readSetting, validateSetting, type SettingKey, type SyncedSettingKey } from '../../src/settingsSchema.ts';

/** Each synced setting's category in the yaml + its built-in default,
 *  DERIVED from the shared table src/settingsSchema.ts (the client's
 *  DEFAULTS come from the same rows). The default is the fallback when a
 *  fresh deployment doesn't have the yaml key set; once written, the yaml
 *  value wins. Add or change a setting in settingsSchema.ts, not here. */
export const FRONTEND_SETTINGS = frontendSettingsTable() as Record<SyncedSettingKey, { category: string; default: any }>;

export type FrontendSettingKey = SyncedSettingKey;
export type FrontendSettingValue = string | number | boolean | string[] | Record<string, string>;

/** Resolve the current value for one setting from a yaml-doc-as-JS.
 *  Returns the built-in default when the yaml doesn't have the key or its
 *  value has the wrong type for the setting (numeric text is its number). */
const warnedYaml = new Set<string>();
function warnBadYaml(key: string, found: string): void {
  if (warnedYaml.has(key)) return;   // once per key per process
  warnedYaml.add(key);
  console.warn(`[config] parley.config.yaml frontend ${key}: ignored a ${found} value of the wrong type; using the default`);
}

function yamlValue(cfg: any, key: FrontendSettingKey): { present: boolean; raw?: unknown } {
  const cat = cfg?.frontend?.[FRONTEND_SETTINGS[key].category];
  return cat && Object.prototype.hasOwnProperty.call(cat, key) ? { present: true, raw: cat[key] } : { present: false };
}

function readOne(cfg: any, key: FrontendSettingKey): FrontendSettingValue {
  const y = yamlValue(cfg, key);
  if (y.present) return readSetting(key, y.raw, warnBadYaml) as FrontendSettingValue;
  return readSetting(key, undefined) as FrontendSettingValue;   // a fresh copy of the default
}

/** Yaml keys whose value has the wrong type for the setting. */
function invalidYamlKeys(cfg: any): Set<string> {
  const out = new Set<string>();
  for (const k of Object.keys(FRONTEND_SETTINGS) as FrontendSettingKey[]) {
    const y = yamlValue(cfg, k);
    if (y.present && !isValidStored(k, y.raw)) out.add(k);
  }
  return out;
}

/** Build the flat `{key: value}` snapshot the PWA consumes. */
export function readAllFrontend(cfg: any): Record<string, FrontendSettingValue> {
  const out: Record<string, FrontendSettingValue> = {};
  for (const k of Object.keys(FRONTEND_SETTINGS) as FrontendSettingKey[]) {
    out[k] = readOne(cfg, k);
  }
  const composer = cfg?.frontend?.composer;
  // An absent OR wrong-typed explicit flag leaves the legacy value in charge.
  if (composer?.liveCallSave === 'full' && !isValidStored('callKeepAudio', composer.callKeepAudio)) out.callKeepAudio = true;
  if (composer?.liveCallSave === 'off' && !isValidStored('callOffRecord', composer.callOffRecord)) out.callOffRecord = true;
  if (cfg?.frontend?.streaming?.agentName === undefined) {
    out.agentName = String(readEnv('PARLEY_AGENT_LABEL') || cfg?.app?.agent_label || '').trim().slice(0, 64);
  }
  return out;
}

/** GET /api/parley/config's `settings`: readAllFrontend minus any yaml
 *  seed of the wrong type. Clients write a seed they are served into the
 *  database once (and the database wins forever after), so a bad seed must
 *  be absent, not replaced by the default — otherwise the default would be
 *  persisted as if it were the operator's choice. A call flag derived from
 *  the legacy liveCallSave stays (that value is valid). */
export function frontendConfigSnapshot(cfg: any): Record<string, FrontendSettingValue> {
  const out = readAllFrontend(cfg);
  const composer = cfg?.frontend?.composer;
  for (const k of invalidYamlKeys(cfg)) {
    const legacy = (k === 'callKeepAudio' && composer?.liveCallSave === 'full')
      || (k === 'callOffRecord' && composer?.liveCallSave === 'off');
    if (!legacy) delete out[k];
  }
  return out;
}

/** Validate + coerce a write against the setting's declared type
 *  (src/settingsSchema.ts). Throws on a wrong-typed value — callers map it
 *  to a 400 and nothing is stored. */
export function coerceValue(key: SettingKey, raw: unknown): FrontendSettingValue {
  const r = validateSetting(key, raw);
  if (r.ok === false) throw new Error((r as { error: string }).error);
  return r.value as FrontendSettingValue;
}

/** Persist one setting back to the yaml document. The proxy's
 *  deployDoc is a YAML.Document so comments + ordering survive the
 *  round-trip. Returns the doc (caller writes to disk). */
export function writeOne(
  doc: YAML.Document.Parsed,
  key: FrontendSettingKey,
  value: FrontendSettingValue,
): void {
  const meta = FRONTEND_SETTINGS[key];
  doc.setIn(['frontend', meta.category, key], value);
}

/** Write the YAML document to `target`, atomically (tmp + rename
 *  to avoid a partial-file read by a concurrent reader).
 *
 *  Symlink-preserving on purpose: a deployment commonly points
 *  `parley.config.yaml` at a file kept in a separate ops/config repo via
 *  a symlink. `rename()` onto a symlink REPLACES the link with a regular
 *  file, so every later settings write lands on a private copy and the
 *  real file silently stops changing — the failure is invisible until
 *  someone notices their config repo has gone stale.
 *  So resolve the link first and stage the temp file beside the REAL
 *  target, which also keeps the rename on one filesystem. */
export async function persist(doc: YAML.Document.Parsed, target: string): Promise<void> {
  let real = target;
  try { real = await fs.realpath(target); } catch { /* not created yet: write through `target` */ }
  const tmp = path.join(path.dirname(real), `.${path.basename(real)}.tmp-${process.pid}`);
  await fs.writeFile(tmp, doc.toString(), 'utf8');
  // Carry the original's mode across the replace (rename keeps the tmp file's).
  try { await fs.chmod(tmp, (await fs.stat(real)).mode); } catch { /* new file: default mode */ }
  await fs.rename(tmp, real);
}
