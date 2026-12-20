/**
 * The Voice step's source of truth: the audio bridge's provider catalogue
 * (audio-bridge/catalogue.py, GET /v1/providers), turned into the `speech`
 * part of the setup status document and into a plan for saving a choice.
 *
 * The bridge declares which speech-to-text, text-to-speech and live-voice
 * providers exist, what each needs and which one it is running. Nothing
 * about a provider is written here: a new one appears in the wizard the day
 * its module lands in audio-bridge/providers/.
 *
 * Two translations happen on the way to the browser:
 *
 *  - Environment variable names stay on the server. In the catalogue a
 *    field's `name` IS the variable it fills and a slot has a `select_env`;
 *    the browser gets neutral field names (`api_key`, `url`, `model`, …),
 *    posts `{slot, option_id, values}`, and `planSave` maps them back.
 *  - The bridge reads its environment once, at boot, so `current` /
 *    `configured` describe the RUNNING bridge. What was saved since lives in
 *    the env file; comparing the two gives each slot an honest `pending`
 *    ("saved, starts after the audio service restarts").
 *
 * When the bridge does not answer there is still something to render: a
 * built-in Deepgram entry (the provider the proxy itself can use), marked
 * `source: "fallback"` — never an empty step.
 *
 * Pure except for `fetchBridgeCatalogue` / `readEnvFile`; no secrets pass
 * through here other than inside the env patch `planSave` returns.
 */
import fs from 'node:fs';

export interface RawField { name: string; label: string; type: 'secret' | 'text' | 'url'; required: boolean; placeholder?: string; help_url?: string }
export interface RawPreset {
  id: string; label: string; values?: Record<string, string>; requires?: string[]; help_url?: string;
  /** Field → placeholder while this preset is chosen (an address only the user knows). */
  placeholders?: Record<string, string>;
  /** Field → the values to pick from while this preset is chosen ('' = the server's default). */
  choices?: Record<string, Array<{ id: string; label: string }>>;
}
export interface RawOption {
  id: string; label: string; description?: string; kind: 'api-key' | 'endpoint';
  fields: RawField[]; capabilities?: string[]; available: boolean; configured?: boolean;
  note?: string; caveats?: string[]; presets?: RawPreset[];
  /** Text to speech: the voices to pick from; absent/null = no fixed list. */
  voices?: Voice[] | null;
}
export interface Voice { id: string; label: string }
export interface RawSlot {
  id: string; label: string; select_env: string | null;
  current: { provider: string; configured: boolean } | null;
  usage?: string;
  options: RawOption[];
}
export interface RawEffectiveSlot { provider: string; label: string; capabilities: string[]; voices?: Voice[] | null }
export interface RawEffective { stt: RawEffectiveSlot | null; tts: RawEffectiveSlot | null; live: { configured: boolean } }
export interface RawCatalogue { slots: RawSlot[]; effective?: RawEffective }

export type SpeechSource = 'bridge' | 'fallback';

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Deepgram Aura voices — the proxy's own read-aloud route speaks in these.
 *  Mirrors audio-bridge/providers/deepgram_aura.py `voices` (the bridge's
 *  list wins when it answers). */
export const AURA_VOICES: Voice[] = [
  ['aura-2-thalia-en', 'Thalia (F, warm)'], ['aura-2-luna-en', 'Luna (F, soft)'], ['aura-2-athena-en', 'Athena (F, mature)'],
  ['aura-2-hera-en', 'Hera (F, confident)'], ['aura-2-stella-en', 'Stella (F, friendly)'], ['aura-2-zeus-en', 'Zeus (M, commanding)'],
  ['aura-2-orion-en', 'Orion (M, deep)'], ['aura-2-arcas-en', 'Arcas (M, natural)'], ['aura-2-perseus-en', 'Perseus (M, youthful)'],
].map(([id, label]) => ({ id, label }));

/** What the wizard can offer with no bridge to ask: Deepgram, which the
 *  proxy's own read-aloud route uses too. Mirrors the Deepgram records in
 *  audio-bridge/providers/deepgram.py and deepgram_aura.py. */
export function fallbackCatalogue(hasDeepgramKey: boolean): RawCatalogue {
  const key: RawField = { name: 'DEEPGRAM_API_KEY', label: 'Deepgram API key', type: 'secret', required: true, help_url: 'https://console.deepgram.com/' };
  return { slots: [
    { id: 'stt', label: 'Speech to text', select_env: 'PARLEY_AUDIO_STT_PROVIDER',
      current: { provider: 'deepgram', configured: hasDeepgramKey },
      options: [{ id: 'deepgram', label: 'Deepgram', kind: 'api-key', fields: [key], available: true, configured: hasDeepgramKey,
        description: 'Live and recorded transcription, with speaker labels for meetings.',
        capabilities: ['batch', 'diarize', 'interim', 'keyterms', 'live'] }] },
    { id: 'tts', label: 'Text to speech', select_env: 'PARLEY_AUDIO_TTS_PROVIDER',
      current: { provider: 'deepgram_aura', configured: hasDeepgramKey },
      options: [{ id: 'deepgram_aura', label: 'Deepgram Aura', kind: 'api-key', fields: [key], available: true, configured: hasDeepgramKey,
        description: 'Streaming speech in Deepgram Aura voices.', capabilities: ['streaming'], voices: AURA_VOICES }] },
  ] };
}

function sane(cat: any): RawCatalogue | null {
  if (!cat || !Array.isArray(cat.slots)) return null;
  const slots: RawSlot[] = [];
  for (const s of cat.slots) {
    if (!s || typeof s.id !== 'string' || !Array.isArray(s.options)) continue;
    const options: RawOption[] = [];
    for (const o of s.options) {
      if (!o || typeof o.id !== 'string' || !Array.isArray(o.fields)) continue;
      const fields = o.fields.filter((f: any) => f && typeof f.name === 'string' && ENV_NAME_RE.test(f.name));
      options.push({ ...o, label: String(o.label || o.id), kind: o.kind === 'endpoint' ? 'endpoint' : 'api-key', fields, available: o.available !== false });
    }
    slots.push({
      id: s.id, label: String(s.label || s.id), options,
      select_env: typeof s.select_env === 'string' && ENV_NAME_RE.test(s.select_env) ? s.select_env : null,
      current: s.current && typeof s.current.provider === 'string' ? { provider: s.current.provider, configured: s.current.configured === true } : null,
      ...(typeof s.usage === 'string' && s.usage ? { usage: s.usage } : {}),
    });
  }
  if (!slots.length) return null;
  const voices = (v: any): Voice[] | null => (Array.isArray(v) ? v.filter((x) => x && typeof x.id === 'string').map((x) => ({ id: x.id, label: String(x.label || x.id) })) : null);
  const eff = (e: any, withVoices: boolean): RawEffectiveSlot | null => (e && typeof e.provider === 'string'
    ? { provider: e.provider, label: String(e.label || e.provider), capabilities: Array.isArray(e.capabilities) ? e.capabilities.map(String) : [],
        ...(withVoices ? { voices: voices(e.voices) } : {}) }
    : null);
  const e = cat.effective;
  return { slots, ...(e && typeof e === 'object' ? { effective: { stt: eff(e.stt, false), tts: eff(e.tts, true), live: { configured: e.live?.configured === true } } } : {}) };
}

/** GET <bridge>/v1/providers. null = unreachable, an older bridge, or junk. */
export async function fetchBridgeCatalogue(
  bridgeUrl: string, opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<RawCatalogue | null> {
  if (!bridgeUrl) return null;
  try {
    const r = await (opts.fetchImpl ?? fetch)(new URL('/v1/providers', bridgeUrl).toString(), {
      signal: AbortSignal.timeout(opts.timeoutMs ?? 1500),
    });
    if (!r.ok) return null;
    return sane(await r.json());
  } catch { return null; }
}

/** KEY=value lines of the env file (what the bridge loads at its next boot). */
export function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && m[2].trim()) out[m[1]] = m[2].trim();
  }
  return out;
}

// ── field names: env on the server, neutral in the browser ───────────

/** env name → the name the browser sees, for one option. Stable for a given
 *  option: derived from the field's type and label, never from the env name. */
export function publicFieldNames(option: RawOption): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const f of option.fields) {
    let base = f.type === 'secret' ? 'api_key' : f.type === 'url' ? 'url'
      : (f.label || 'value').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'value';
    let name = base;
    for (let n = 2; used.has(name); n++) name = `${base}_${n}`;
    used.add(name);
    out.set(f.name, name);
  }
  return out;
}

const requiredEnvs = (o: RawOption): string[] => o.fields.filter((f) => f.required).map((f) => f.name);

/** Every value the option needs is in the env file (so a restart would
 *  configure it), or the running bridge already has it. */
function keySaved(o: RawOption, fileEnv: Record<string, string>): boolean {
  if (o.configured === true) return true;
  const req = requiredEnvs(o);
  return req.length > 0 && req.every((n) => !!fileEnv[n]);
}

/** The option the env file selects for a slot — what the bridge will run
 *  after its next restart — when everything that option needs is saved. */
function savedSelection(slot: RawSlot, fileEnv: Record<string, string>): RawOption | null {
  let id: string | null;
  if (slot.select_env) id = fileEnv[slot.select_env] || slot.current?.provider || null;
  else id = slot.options.find((o) => o.available && requiredEnvs(o).length > 0 && requiredEnvs(o).every((n) => !!fileEnv[n]))?.id ?? null;
  const o = slot.options.find((x) => x.id === id && x.available);
  if (!o) return null;
  const req = requiredEnvs(o);
  // Selected through its saved key, or through a key the running bridge
  // already has (one provider key serving a second slot).
  return (req.length > 0 && req.every((n) => !!fileEnv[n])) || o.configured === true ? o : null;
}

// ── the `speech` part of the status document ─────────────────────────

export interface SpeechOptionView {
  id: string; label: string; description: string; kind: 'api-key' | 'endpoint';
  fields: Array<{ name: string; label: string; type: string; required: boolean; placeholder?: string; help_url?: string }>;
  available: boolean; capabilities: string[];
  /** The running audio service has what this option needs. */
  configured: boolean;
  /** `current`: the audio service runs it now. `pending`: saved, starts at
   *  the next restart. null: not this slot's choice. */
  state: 'current' | 'pending' | null;
  /** Its key is already saved (for another slot): selectable with no typing. */
  key_saved: boolean;
  note?: string; caveats?: string[];
  presets?: Array<{
    id: string; label: string; values: Record<string, string>; requires: string[]; help_url?: string;
    placeholders?: Record<string, string>; choices?: Record<string, Array<{ id: string; label: string }>>;
  }>;
  /** A "Test connection" button applies (the live slot: the bridge tries the server). */
  testable?: boolean;
}
export interface SpeechSlotView {
  id: string; label: string;
  status: 'ready' | 'pending' | 'missing' | 'unavailable';
  provider?: string; provider_label?: string;
  pending?: { provider: string; provider_label: string };
  usage?: string;
  options: SpeechOptionView[];
}
export interface SpeechStatus { source: SpeechSource; detail?: string; slots: SpeechSlotView[]; restart_required: boolean; effective?: SpeechEffective }

/** `{ENV_NAME: x}` → `{ key: {public_name: x} }`, dropping unknown fields
 *  and values `clean` refuses; nothing when nothing is left. */
function publicMap<T>(m: Record<string, unknown> | undefined, names: Map<string, string>, clean: (v: any) => T | null, key: string): Record<string, Record<string, T>> {
  if (!m || typeof m !== 'object') return {};
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(m)) {
    const name = names.get(k);
    const c = name ? clean(v) : null;
    if (name && c !== null) out[name] = c;
  }
  return Object.keys(out).length ? { [key]: out } : {};
}

export function buildSpeechStatus(
  cat: RawCatalogue, source: SpeechSource, fileEnv: Record<string, string>,
  opts: { fallbackRestartPending?: boolean } = {},
): SpeechStatus {
  const slots: SpeechSlotView[] = cat.slots.map((slot) => {
    const current = slot.current?.configured ? slot.options.find((o) => o.id === slot.current!.provider) ?? null : null;
    const saved = savedSelection(slot, fileEnv);
    // In fallback there is no running-bridge truth to differ from.
    const pending = source === 'bridge' && saved && saved.id !== current?.id ? saved : null;
    const options: SpeechOptionView[] = slot.options.map((o) => {
      const names = publicFieldNames(o);
      const state = pending?.id === o.id ? 'pending' as const : current?.id === o.id ? 'current' as const : null;
      const presets = (o.presets || []).filter((p) => p && typeof p.id === 'string').map((p) => ({
        id: p.id, label: String(p.label || p.id),
        values: Object.fromEntries(Object.entries(p.values || {}).filter(([k]) => names.has(k)).map(([k, v]) => [names.get(k)!, String(v)])),
        requires: (p.requires || []).filter((k) => names.has(k)).map((k) => names.get(k)!),
        ...(p.help_url ? { help_url: p.help_url } : {}),
        ...publicMap(p.placeholders, names, (v) => (typeof v === 'string' && v.length <= 200 ? v : null), 'placeholders'),
        ...publicMap(p.choices, names, (v) => (Array.isArray(v)
          ? v.filter((c: any) => c && typeof c.id === 'string').slice(0, 50).map((c: any) => ({ id: c.id, label: String(c.label || c.id || 'Default') }))
          : null), 'choices'),
      }));
      return {
        id: o.id, label: o.label, description: String(o.description || ''), kind: o.kind,
        fields: o.available ? o.fields.map((f) => ({ name: names.get(f.name)!, label: f.label, type: f.type, required: !!f.required,
          ...(f.placeholder ? { placeholder: f.placeholder } : {}), ...(f.help_url ? { help_url: f.help_url } : {}) })) : [],
        available: o.available, capabilities: Array.isArray(o.capabilities) ? o.capabilities.map(String) : [],
        configured: o.available && o.configured === true,
        state,
        key_saved: o.available && state === null && keySaved(o, fileEnv),
        ...(o.note ? { note: String(o.note) } : {}),
        ...(Array.isArray(o.caveats) && o.caveats.length ? { caveats: o.caveats.map(String) } : {}),
        ...(o.available && presets.length ? { presets } : {}),
        ...(o.available && slot.id === 'live' && o.kind === 'endpoint' ? { testable: true } : {}),
      };
    });
    const status = pending ? 'pending' : current ? 'ready' : slot.options.some((o) => o.available) ? 'missing' : 'unavailable';
    return {
      id: slot.id, label: slot.label, status,
      ...(current ? { provider: current.id, provider_label: current.label } : {}),
      ...(pending ? { pending: { provider: pending.id, provider_label: pending.label } } : {}),
      ...(slot.usage ? { usage: slot.usage } : {}),
      options,
    };
  });
  return {
    source,
    ...(source === 'fallback' ? { detail: 'The audio service is not answering, so only Deepgram can be set up right now.' } : {}),
    slots,
    restart_required: source === 'bridge' ? slots.some((s) => s.status === 'pending') : !!opts.fallbackRestartPending,
  };
}

/** Recordings (meetings, voice memos) can be transcribed: the selected
 *  speech-to-text provider is configured and declares `batch`. */
export function canTranscribeRecordings(cat: RawCatalogue | null): boolean {
  const stt = cat?.slots.find((s) => s.id === 'stt');
  if (!stt?.current?.configured) return false;
  const o = stt.options.find((x) => x.id === stt.current!.provider);
  return !!o && (o.capabilities || []).includes('batch');
}

// ── saving a choice ──────────────────────────────────────────────────

export interface SavePlan {
  slot: RawSlot; option: RawOption;
  /** KEY → value to write to the env file; null removes the line. */
  patch: Record<string, string | null>;
  /** Secret values in the patch (for redaction and validation), by env name. */
  secrets: Record<string, string>;
}
export interface SaveRefusal { status: number; message: string }

const URL_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);

export function planSave(cat: RawCatalogue, body: any, fileEnv: Record<string, string>): SavePlan | SaveRefusal {
  const slotId = typeof body?.slot === 'string' && body.slot ? body.slot : 'stt';
  const slot = cat.slots.find((s) => s.id === slotId);
  if (!slot) return { status: 404, message: 'unknown speech slot' };
  const option = slot.options.find((o) => o.id === String(body?.option_id || ''));
  if (!option) return { status: 400, message: `unknown ${slot.label.toLowerCase()} option` };
  if (!option.available) return { status: 400, message: `${option.label} is not available yet.` };

  const names = publicFieldNames(option);
  const given: Record<string, string> = {};
  const values = body?.values && typeof body.values === 'object' ? body.values : {};
  for (const f of option.fields) {
    const raw = values[names.get(f.name)!];
    const v = typeof raw === 'string' ? raw.trim() : '';
    if (!v) continue;
    if (v.length > 2048 || /[\s\x00-\x1f\x7f]/.test(v)) return { status: 400, message: `${f.label}: that value is not valid (no spaces or line breaks).` };
    if (f.type === 'url') {
      let ok = false;
      try { ok = URL_SCHEMES.has(new URL(v).protocol); } catch { ok = false; }
      if (!ok) return { status: 400, message: `${f.label} must start with http://, https://, ws:// or wss://` };
    }
    given[f.name] = v;
  }
  const anyGiven = Object.keys(given).length > 0;
  for (const f of option.fields) {
    if (!f.required || given[f.name]) continue;
    // Reuse: nothing typed, and the value is already saved (or the running bridge has it).
    if (!anyGiven && (fileEnv[f.name] || option.configured === true)) continue;
    if (anyGiven && option.kind === 'api-key' && (fileEnv[f.name] || option.configured === true)) continue;
    return { status: 400, message: `${f.label} is required` };
  }
  const patch: Record<string, string | null> = {};
  if (anyGiven) {
    for (const f of option.fields) {
      if (given[f.name]) patch[f.name] = given[f.name];
      // An endpoint is replaced whole: an old key or model must not follow
      // the user to a different server.
      else if (option.kind === 'endpoint') patch[f.name] = null;
    }
  }
  if (slot.select_env) patch[slot.select_env] = option.id;
  const secrets: Record<string, string> = {};
  for (const f of option.fields) if (f.type === 'secret' && given[f.name]) secrets[f.name] = given[f.name];
  return { slot, option, patch, secrets };
}

// ── testing a connection (the live slot) ─────────────────────────────

export interface TestPlan { slot: RawSlot; option: RawOption; values: Record<string, string> }

/** What to ask the bridge to test: `{slot, option_id, values}` from the
 *  browser (neutral field names) → env-named values. Only the live slot's
 *  endpoint options can be tested: the bridge tries the server itself.
 *  Nothing typed = test what is saved (the bridge uses its own config). */
export function planTest(cat: RawCatalogue, body: any): TestPlan | SaveRefusal {
  const slot = cat.slots.find((s) => s.id === (typeof body?.slot === 'string' && body.slot ? body.slot : 'live'));
  if (!slot || slot.id !== 'live') return { status: 400, message: 'only a live voice server can be tested' };
  const option = slot.options.find((o) => o.id === String(body?.option_id || ''));
  if (!option || !option.available || option.kind !== 'endpoint') return { status: 400, message: 'unknown live voice option' };
  const names = publicFieldNames(option);
  const raw = body?.values && typeof body.values === 'object' ? body.values : {};
  const values: Record<string, string> = {};
  for (const f of option.fields) {
    const v = raw[names.get(f.name)!];
    const t = typeof v === 'string' ? v.trim() : '';
    if (!t) continue;
    if (t.length > 2048 || /[\s\x00-\x1f\x7f]/.test(t)) return { status: 400, message: `${f.label}: that value is not valid (no spaces or line breaks).` };
    if (f.type === 'url') {
      let ok = false;
      try { ok = URL_SCHEMES.has(new URL(t).protocol); } catch { ok = false; }
      if (!ok) return { status: 400, message: `${f.label} must start with http://, https://, ws:// or wss://` };
    }
    values[f.name] = t;
  }
  // A key or voice alone, with no address: test the saved server as saved.
  const hasUrl = option.fields.some((f) => f.type === 'url' && !!values[f.name]);
  return { slot, option, values: hasUrl ? values : {} };
}

// ── what speech can do right now ─────────────────────────────────────

/** The one document the app gates its own settings on (which rows of
 *  Settings and of the call menu apply). `stt` / `tts` are null when the
 *  selected provider is not configured. `read_aloud` is the proxy's own
 *  route for reading a reply aloud OUTSIDE a call: Deepgram-only for now. */
export interface SpeechEffective {
  source: SpeechSource;
  stt: { provider: string; label: string; capabilities: string[] } | null;
  tts: { provider: string; label: string; capabilities: string[]; voices: Voice[] | null } | null;
  live: { configured: boolean };
  read_aloud: { available: boolean; voices: Voice[] };
}

export function buildEffective(cat: RawCatalogue, source: SpeechSource, hasDeepgramKey: boolean): SpeechEffective {
  // An older bridge has no `effective`: derive it from the slots it does send.
  const fromSlot = (id: string, withVoices: boolean) => {
    const slot = cat.slots.find((s) => s.id === id);
    if (!slot?.current?.configured) return null;
    const o = slot.options.find((x) => x.id === slot.current!.provider);
    return { provider: slot.current.provider, label: o?.label || slot.current.provider, capabilities: (o?.capabilities || []).map(String),
      ...(withVoices ? { voices: Array.isArray(o?.voices) ? o!.voices! : null } : {}) };
  };
  const e = cat.effective;
  const stt = e ? e.stt : fromSlot('stt', false);
  const tts = (e ? e.tts : fromSlot('tts', true)) as SpeechEffective['tts'];
  const live = e ? e.live.configured : !!cat.slots.find((s) => s.id === 'live')?.current?.configured;
  const aura = cat.slots.flatMap((s) => s.options).find((o) => o.id === 'deepgram_aura')?.voices;
  return {
    source,
    stt: stt ? { provider: stt.provider, label: stt.label, capabilities: stt.capabilities } : null,
    tts: tts ? { provider: tts.provider, label: tts.label, capabilities: tts.capabilities, voices: tts.voices ?? null } : null,
    live: { configured: live },
    read_aloud: { available: hasDeepgramKey, voices: Array.isArray(aura) && aura.length ? aura : AURA_VOICES },
  };
}
