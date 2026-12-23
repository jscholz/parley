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
// without knowing the category. This mapping module is the single
// source of truth for "which settings exist + which category they
// live under in the yaml."
//
// Per-device settings (mic device, local TTS voice) stay in browser
// localStorage — their values can't be deployment-defaults.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import YAML from 'yaml';
import { readEnv } from '../env.mjs';

/** Each setting's category in the yaml + its built-in default. The
 *  default is the fallback when a fresh deployment doesn't have the
 *  yaml key set; once written, the yaml value wins. */
export const FRONTEND_SETTINGS = {
  // Streaming (mic + STT + TTS + voice-flow)
  streamingEngine:        { category: 'streaming',       default: 'server' },
  ttsEngine:              { category: 'streaming',       default: 'server' },
  voice:                  { category: 'streaming',       default: 'aura-2-thalia-en' },
  // Voice chosen per text-to-speech provider OTHER than Deepgram Aura (which
  // keeps `voice`): { <provider id>: <voice id> }. Switching provider and
  // back brings each choice back instead of overwriting it.
  ttsVoices:              { category: 'streaming',       default: {} },
  // tts + realtime default ON, as in src/settings.ts DEFAULTS. They were false
  // here until 2026-12-19: on a fresh server the client synced these values,
  // so a live call opened text-only (the bridge speaks only in 'talk' mode,
  // which the client picks when tts is on) — replies arrived but were never
  // spoken. A deployment that already wrote either key keeps its value.
  tts:                    { category: 'streaming',       default: true },
  silenceSec:             { category: 'streaming',       default: 30 },
  commitPhrase:           { category: 'streaming',       default: 'over' },
  commitDelaySec:         { category: 'streaming',       default: 0 },
  // Interaction (mic-meter + barge + wake lock + audio feedback)
  // (autoFallback / autoSend / bargeThreshold retired 2026-08-04 — the
  // decorative-settings audit found no consumer for any of them; stale
  // yaml values for removed keys are simply ignored on read.)
  bargeIn:                { category: 'interaction',     default: true },
  // Silero positiveSpeechThreshold (0..1). Replaces bargeThreshold for
  // barge sensitivity now that the BargeDetector is VAD-only. Slider
  // maps 0..100% to 1.0..0.0 inversely; 0% sets bargeIn=false (kill).
  bargeVadThreshold:      { category: 'interaction',     default: 0.5 },
  wakeLock:               { category: 'interaction',     default: true },
  audioFeedbackVolume:    { category: 'interaction',     default: 0.85 },
  // Hotkeys (modifier+key strings). hotkeyToggleCall replaced
  // hotkeyCallMode in 2026-05 with the two-button-split refactor — old
  // value silently migrates in src/settings.ts:migrateMicCallToButtonSplit.
  // hotkeyAutoSend retired in the mic-gesture refactor (no autoSend
  // setting to flip; PTT memo always sends, tap dictation never does).
  hotkeyToggleCall:       { category: 'hotkeys',         default: 'Cmd+Shift+C' },
  hotkeyToggleMic:        { category: 'hotkeys',         default: 'Cmd+Shift+D' },
  // One example combo; the client generalizes its digit to 1…9.
  hotkeyDocTabs:          { category: 'hotkeys',         default: 'Cmd+1' },
  // Meeting-polish #25. NOTE (2026-08-10 regression lesson): every
  // synced key added to src/settings.ts DEFAULTS MUST land here too —
  // a client-only key flips revalidate()'s missing-key backfill branch
  // on every boot (404 writebacks + a spurious settings-changed event).
  hotkeyToggleMeeting:    { category: 'hotkeys',         default: 'Cmd+Shift+M' },
  // Keyboard loop: focus the composer / focus the session list. See the
  // rationale in src/settings.ts. (Landing here as well as there is the
  // rule stated in the note above — not optional.)
  hotkeyFocusComposer:    { category: 'hotkeys',         default: 'Cmd+Shift+Enter' },
  hotkeyFocusSessions:    { category: 'hotkeys',         default: 'Cmd+Shift+J' },
  hotkeyToggleArtifacts:  { category: 'hotkeys',         default: 'Cmd+Shift+A' },
  hotkeyToggleActivity:   { category: 'hotkeys',         default: 'Cmd+Shift+E' },
  hotkeyTogglePins:       { category: 'hotkeys',         default: 'Cmd+Shift+P' },
  // Agent-activity surfacing (tool-call + tool-result row rendering)
  agentActivity:          { category: 'agent_activity',  default: 'summary' },
  // Display
  // contentSize moved to per-device localStorage 2026-05-19.
  // See src/settings.ts PER_DEVICE_KEYS for the new home.
  theme:                  { category: 'display',         default: 'dark' },
  // Call-button transport selector. micCall + streaming + micAutoSend
  // were retired (two-button split + mic-gesture model); silent
  // migration in src/settings.ts:migrateMicCallToButtonSplit.
  //
  // Mic button is now gesture-driven: tap = live dictation to composer
  // cursor, hold = PTT memo (fire-and-forget). No settings to flip.
  // Call button hosts the two real toggles:
  //   realtime   — WebRTC duplex (true) vs. turn-based Listen (false).
  //   tts        — speak agent replies during a call (in 'streaming' above).
  //
  // Handsfree triggers (commitPhrase + silenceSec, both in 'streaming'
  // category above) are shared across both modes via
  // src/audio/shared/handsfree.ts. listenSttEngine stays in
  // localStorage (per-device) — Web Speech API support varies by
  // browser; proxy doesn't carry it.
  realtime:               { category: 'composer',        default: true },
  // Live voice: a speech-to-speech call when the audio bridge has a live
  // provider configured (docs/LIVE_VOICE.md). See src/settings.ts
  // DEFAULTS.liveVoice and src/audio/realtime/callStyle.ts.
  agentName:              { category: 'streaming',       default: '' },
  meetingAgentEcho:       { category: 'streaming',       default: 'browser' },
  meetingAgentSpeak:      { category: 'streaming',       default: 'addressed' },
  agentAliases:           { category: 'streaming',       default: [] },
  agentAbout:             { category: 'streaming',       default: '' },
  liveCallSave:           { category: 'composer',        default: 'text' },
  callKeepAudio:          { category: 'composer',        default: false },
  callOffRecord:          { category: 'composer',        default: false },
  liveVoice:              { category: 'composer',        default: false },
  // Dictation mode: true = live streaming dictation into the composer;
  // false = batch the whole utterance through /transcribe on stop and
  // drop the transcript into the composer without auto-send (long-form
  // punctuation fix). See src/settings.ts DEFAULTS.dictateRealtime.
  dictateRealtime:        { category: 'composer',        default: true },
  // Two-pass live dictation (2026-12-17): on stop, the dictation's audio is
  // transcribed again in one pass by the audio bridge (dictation_final.py)
  // and replaces the live words. The iPhone app and the web's live dictation
  // (src/audio/realtime/dictate.ts finish()) both honour it.
  dictationTwoPass:       { category: 'composer',        default: true },
  // Pinned sessions: JSON-encoded ordered array of session ids, stored
  // as a STRING (coerceValue is scalar-only). Written programmatically
  // by src/sessionPins.ts; no Settings-pane row. '' = no pins.
  pinnedSessions:         { category: 'composer',        default: '' },
  // Per-session identity map (nickname + per-session TTS voice), JSON-
  // encoded STRING. Written programmatically by src/sessionIdentity.ts;
  // no Settings-pane row. '' = no identities.
  sessionIdentities:      { category: 'composer',        default: '' },
} as const;

export type FrontendSettingKey = keyof typeof FRONTEND_SETTINGS;
export type FrontendSettingValue = string | number | boolean | string[];

/** Resolve the current value for one setting from a yaml-doc-as-JS.
 *  Returns the built-in default when the yaml doesn't have the key. */
function readOne(cfg: any, key: FrontendSettingKey): FrontendSettingValue {
  const meta = FRONTEND_SETTINGS[key];
  const cat = cfg?.frontend?.[meta.category];
  if (cat && Object.prototype.hasOwnProperty.call(cat, key)) {
    return cat[key];
  }
  return meta.default as FrontendSettingValue;
}

/** Build the flat `{key: value}` snapshot the PWA consumes. */
export function readAllFrontend(cfg: any): Record<string, FrontendSettingValue> {
  const out: Record<string, FrontendSettingValue> = {};
  for (const k of Object.keys(FRONTEND_SETTINGS) as FrontendSettingKey[]) {
    out[k] = readOne(cfg, k);
  }
  const composer = cfg?.frontend?.composer;
  if (composer?.liveCallSave === 'full' && composer.callKeepAudio == null) out.callKeepAudio = true;
  if (composer?.liveCallSave === 'off' && composer.callOffRecord == null) out.callOffRecord = true;
  if (cfg?.frontend?.streaming?.agentName === undefined) {
    out.agentName = String(readEnv('PARLEY_AGENT_LABEL') || cfg?.app?.agent_label || '').trim().slice(0, 64);
  }
  return out;
}

/** Validate + coerce a POST body's value against the declared
 *  setting type (inferred from the default). Throws on type
 *  mismatch — propagates to a 400 to the PWA. */
export function coerceValue(key: FrontendSettingKey, raw: unknown): FrontendSettingValue {
  if (key === 'agentName' && typeof raw === 'string') {
    if (raw.trim().length > 64) throw new Error('Name exceeds 64 characters');
    return raw.trim();
  }
  if (key === 'meetingAgentEcho' && raw !== 'server' && raw !== 'browser') throw new Error('Invalid meeting echo mode');
  if (key === 'meetingAgentSpeak' && raw !== 'free' && raw !== 'addressed') throw new Error('Invalid meeting speech mode');
  if (key === 'agentAliases') {
    if (!Array.isArray(raw) || raw.length > 8 || raw.some(n => typeof n !== 'string' || !n.trim() || n.length > 64))
      throw new Error('Expected up to eight names of 1–64 characters');
    return raw.map(n => n.trim());
  }
  if (key === 'agentAbout' && typeof raw === 'string' && raw.length > 1000) throw new Error('About exceeds 1000 characters');
  if (key === 'liveCallSave' && raw !== 'full' && raw !== 'text' && raw !== 'off') {
    throw new Error('Expected full, text or off for liveCallSave');
  }
  const meta = FRONTEND_SETTINGS[key];
  const def = meta.default;
  if (typeof def === 'boolean') {
    if (typeof raw !== 'boolean') throw new Error(`expected boolean for ${key}; got ${typeof raw}`);
    return raw;
  }
  if (typeof def === 'number') {
    const n = typeof raw === 'number' ? raw : Number(raw);
    if (!Number.isFinite(n)) throw new Error(`expected number for ${key}; got ${JSON.stringify(raw)}`);
    return n;
  }
  if (typeof def === 'string') {
    if (typeof raw !== 'string') throw new Error(`expected string for ${key}; got ${typeof raw}`);
    return raw;
  }
  throw new Error(`unsupported default type for ${key}`);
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
 *  someone notices their config repo has gone stale (field, 2026-09-07).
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
