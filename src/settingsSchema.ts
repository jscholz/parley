/**
 * The ONE table of user settings: for every key, its default, its type
 * (with allowed values / range) and its scope. Plain data plus a few pure
 * functions, no imports, so the browser bundle (src/settings.ts) and the
 * proxy (proxy/parley/frontend-config.ts, the PUT /api/parley/prefs
 * delegate) both load this same file.
 *
 * Before this table a synced setting had to be declared twice — the
 * client's DEFAULTS and the proxy's FRONTEND_SETTINGS — and forgetting one
 * made the key device-local or flipped the client's YAML backfill on every
 * boot. Both views are now DERIVED from SETTINGS below:
 *   - settings.ts DEFAULTS        = settingsDefaults()
 *   - settings.ts PER_DEVICE_KEYS = keysWithScope('device')
 *   - FRONTEND_SETTINGS           = frontendSettingsTable()
 * Adding a setting is one row here (plus its UI wiring). The guard test is
 * src/settingsSchema.test.ts.
 *
 * Scopes:
 *   synced — the account's preference: one row per key in the backend's
 *            user_settings table (GET/PUT /api/parley/prefs), seeded once
 *            from parley.config.yaml `frontend.<category>.<key>`; the iPhone
 *            app reads and writes the same rows.
 *   device — this browser only (localStorage `parley.settings.v2`).
 * Not in this table on purpose: rows of the same prefs table that a module
 * owns with its own protocol (OTHER_PREFS_ROWS below), push preferences
 * (/api/parley/notifications/preferences), storage policy, and the agent's
 * own knobs (/v1/settings/*, described by the backend at runtime).
 *
 * Validation (validateSetting / readSetting) is about the value's SHAPE:
 * a wrong-typed value is refused on write at the proxy and replaced by the
 * default on read at the client, so one bad row can never reach the code
 * that reads it (e.g. a string "true" in callOffRecord, which the consent
 * check compares with `=== true`). Valid values pass through unchanged.
 */

export type SettingScope = 'synced' | 'device';

export type SettingType =
  | { kind: 'boolean' }
  | { kind: 'number'; min?: number; max?: number }
  | { kind: 'enum'; values: readonly string[] }
  /** Free text. `trim`: written trimmed, and maxLength counts the trimmed text. */
  | { kind: 'string'; maxLength?: number; trim?: boolean }
  /** A key combination such as "Cmd+Shift+C"; '' = disabled. */
  | { kind: 'hotkey' }
  /** Text holding JSON that its owning module parses ('' = empty). */
  | { kind: 'jsonText' }
  /** Items are written trimmed; each must be non-blank and at most itemMaxLength (untrimmed). */
  | { kind: 'stringList'; maxItems?: number; itemMaxLength?: number }
  | { kind: 'stringMap' };

export interface SettingSpec {
  scope: SettingScope;
  /** parley.config.yaml group (`frontend.<category>.<key>`); synced keys only. */
  category?: string;
  type: SettingType;
  default: unknown;
}

const BOOL = { kind: 'boolean' } as const;
const HOTKEY = { kind: 'hotkey' } as const;
const TEXT = { kind: 'string' } as const;
const ENGINE = { kind: 'enum', values: ['server', 'local'] } as const;

/** Order is the client's iteration order (cache, YAML backfill writes). */
export const SETTINGS = {
  tts:                   { scope: 'synced', category: 'streaming',      type: BOOL, default: true },
  voice:                 { scope: 'synced', category: 'streaming',      type: TEXT, default: 'aura-2-thalia-en' },
  // Voice per text-to-speech provider other than Deepgram Aura (which keeps
  // `voice`): { <provider id>: <voice id> } (src/speechCapabilities.ts).
  ttsVoices:             { scope: 'synced', category: 'streaming',      type: { kind: 'stringMap' }, default: {} },
  micDevice:             { scope: 'device',                             type: TEXT, default: '' },
  // Non-'local' values have always meant the server engine.
  streamingEngine:       { scope: 'synced', category: 'streaming',      type: ENGINE, default: 'server' },
  // Mic tap: true = live streaming dictation, false = one batch transcription on stop.
  dictateRealtime:       { scope: 'synced', category: 'composer',       type: BOOL, default: true },
  // Two-pass live dictation: the whole dictation is transcribed again on stop.
  dictationTwoPass:      { scope: 'synced', category: 'composer',       type: BOOL, default: true },
  ttsEngine:             { scope: 'synced', category: 'streaming',      type: ENGINE, default: 'server' },
  ttsVoiceLocal:         { scope: 'device',                             type: TEXT, default: '' },
  wakeLock:              { scope: 'synced', category: 'interaction',    type: BOOL, default: true },
  commitPhrase:          { scope: 'synced', category: 'streaming',      type: TEXT, default: 'over' },
  // Send-word → commit grace (s); 0 = commit at once.
  commitDelaySec:        { scope: 'synced', category: 'streaming',      type: { kind: 'number', min: 0 }, default: 0 },
  // Auto-send after this much silence (s); 0 = off.
  silenceSec:            { scope: 'synced', category: 'streaming',      type: { kind: 'number', min: 0 }, default: 30 },
  bargeIn:               { scope: 'synced', category: 'interaction',    type: BOOL, default: true },
  // Silero positiveSpeechThreshold; lower = more sensitive.
  bargeVadThreshold:     { scope: 'synced', category: 'interaction',    type: { kind: 'number', min: 0, max: 1 }, default: 0.5 },
  contentSize:           { scope: 'device',                             type: { kind: 'number', min: 0 }, default: 15 },
  // Per-side margin of the chat column, % (wide screens only).
  transcriptGutter:      { scope: 'device',                             type: { kind: 'number', min: 0 }, default: 12 },
  readerWidthPct:        { scope: 'device',                             type: { kind: 'number', min: 0 }, default: 65 },
  panelMaxWidthPct:      { scope: 'device',                             type: { kind: 'number', min: 0 }, default: 60 },
  captureDiarize:        { scope: 'device',                             type: BOOL, default: true },
  composerSpellcheck:    { scope: 'device',                             type: BOOL, default: true },
  captureAutoIngest:     { scope: 'device',                             type: BOOL, default: true },
  audioFeedbackVolume:   { scope: 'synced', category: 'interaction',    type: { kind: 'number', min: 0, max: 1 }, default: 0.85 },
  theme:                 { scope: 'synced', category: 'display',        type: { kind: 'enum', values: ['dark', 'light', 'auto'] }, default: 'dark' },
  hotkeyToggleCall:      { scope: 'synced', category: 'hotkeys',        type: HOTKEY, default: 'Cmd+Shift+C' },
  hotkeyToggleMic:       { scope: 'synced', category: 'hotkeys',        type: HOTKEY, default: 'Cmd+Shift+D' },
  // One example combo; the client applies its modifiers to digits 0…9.
  hotkeyDocTabs:         { scope: 'synced', category: 'hotkeys',        type: HOTKEY, default: 'Cmd+Alt+1' },
  hotkeyToggleMeeting:   { scope: 'synced', category: 'hotkeys',        type: HOTKEY, default: 'Cmd+Shift+M' },
  hotkeyFocusComposer:   { scope: 'synced', category: 'hotkeys',        type: HOTKEY, default: 'Cmd+Shift+Enter' },
  hotkeyFocusSessions:   { scope: 'synced', category: 'hotkeys',        type: HOTKEY, default: 'Cmd+Shift+J' },
  hotkeyToggleArtifacts: { scope: 'synced', category: 'hotkeys',        type: HOTKEY, default: 'Cmd+Shift+A' },
  agentActivity:         { scope: 'synced', category: 'agent_activity', type: { kind: 'enum', values: ['off', 'summary', 'full'] }, default: 'summary' },
  // Call transport: WebRTC duplex (true) vs turn-based Listen (false).
  realtime:              { scope: 'synced', category: 'composer',       type: BOOL, default: true },
  // Speech-to-speech call when the bridge has a live provider (docs/LIVE_VOICE.md).
  liveVoice:             { scope: 'synced', category: 'composer',       type: BOOL, default: false },
  // Voice profile. An absent agentName is seeded from the deployment's label.
  agentName:             { scope: 'synced', category: 'streaming',      type: { kind: 'string', maxLength: 64, trim: true }, default: '' },
  meetingAgentSpeak:     { scope: 'synced', category: 'streaming',      type: { kind: 'enum', values: ['addressed', 'free'] }, default: 'addressed' },
  meetingAgentEcho:      { scope: 'synced', category: 'streaming',      type: { kind: 'enum', values: ['browser', 'server'] }, default: 'browser' },
  agentAliases:          { scope: 'synced', category: 'streaming',      type: { kind: 'stringList', maxItems: 8, itemMaxLength: 64 }, default: [] },
  agentAbout:            { scope: 'synced', category: 'streaming',      type: { kind: 'string', maxLength: 1000 }, default: '' },
  // Legacy call privacy, superseded by callKeepAudio + callOffRecord; read
  // for migration only (the client never writes it).
  liveCallSave:          { scope: 'synced', category: 'composer',       type: { kind: 'enum', values: ['full', 'text', 'off'] }, default: 'text' },
  callKeepAudio:         { scope: 'synced', category: 'composer',       type: BOOL, default: false },
  callOffRecord:         { scope: 'synced', category: 'composer',       type: BOOL, default: false },
  // Listen-mode send-word detector ('server' was never wired; migrated to 'local').
  listenSttEngine:       { scope: 'device',                             type: { kind: 'enum', values: ['local', 'silence-only'] }, default: 'local' },
  // Ordered pinned chat ids, JSON text (src/sessionPins.ts); '' = none.
  pinnedSessions:        { scope: 'synced', category: 'composer',       type: { kind: 'jsonText' }, default: '' },
  // Per-chat nickname/voice map, JSON text (src/sessionIdentity.ts); '' = none.
  sessionIdentities:     { scope: 'synced', category: 'composer',       type: { kind: 'jsonText' }, default: '' },
} as const satisfies Record<string, SettingSpec>;

export type SettingKey = keyof typeof SETTINGS;

/** Rows of the same prefs table that a module owns with its own protocol;
 *  listed so the guard test knows every key that rides /api/parley/prefs. */
export const OTHER_PREFS_ROWS = {
  stt_keyterms: 'src/keyterms.ts — transcription vocabulary, compare-and-swap writes',
} as const;

/** Keys retired from SETTINGS. Stored values are ignored on read (the
 *  client only applies keys in SETTINGS, the proxy only reads YAML for
 *  them); rows may linger in older databases and YAML files. */
export const RETIRED_SETTINGS = [
  'autoFallback', 'autoSend', 'bargeThreshold', 'hotkeyAutoSend', 'hotkeyCallMode',
  'hotkeyToggleActivity', 'hotkeyTogglePins', 'listenSendword', 'listenSilenceSec',
  'micAutoSend', 'micCall', 'streaming',
] as const;

type ValueOf<T> =
  T extends { kind: 'boolean' } ? boolean
  : T extends { kind: 'number' } ? number
  : T extends { kind: 'enum'; values: readonly (infer V)[] } ? V
  : T extends { kind: 'stringList' } ? string[]
  : T extends { kind: 'stringMap' } ? Record<string, string>
  : string;

export type SettingsValues = { -readonly [K in SettingKey]: ValueOf<(typeof SETTINGS)[K]['type']> };

/** Keys with scope 'synced' (the proxy's FRONTEND_SETTINGS / yaml keys). */
export type SyncedSettingKey = { [K in SettingKey]: (typeof SETTINGS)[K]['scope'] extends 'synced' ? K : never }[SettingKey];

const SPECS: Record<string, SettingSpec> = SETTINGS;
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
/** Own-property lookup: inherited names (`__proto__`, `toString`) are unknown keys. */
const specOf = (key: string): SettingSpec | undefined => (own(SPECS, key) ? SPECS[key] : undefined);
/** A fresh copy of a default, so no caller can mutate the table's own list/map. */
const fresh = (v: unknown): unknown => (Array.isArray(v) ? [...v] : v && typeof v === 'object' ? { ...v } : v);

export function isSettingKey(key: string): key is SettingKey { return own(SETTINGS, key); }

export function keysWithScope(scope: SettingScope): SettingKey[] {
  return (Object.keys(SETTINGS) as SettingKey[]).filter(k => SPECS[k].scope === scope);
}

/** Built-in default of every key (the client's DEFAULTS). */
export function settingsDefaults(): SettingsValues {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(SETTINGS)) out[k] = fresh(SPECS[k].default);
  return out as SettingsValues;
}

/** The proxy's view: synced keys with their YAML category and default. */
export function frontendSettingsTable(): Record<SyncedSettingKey, { category: string; default: unknown }> {
  const out: Record<string, { category: string; default: unknown }> = {};
  for (const k of keysWithScope('synced')) out[k] = { category: SPECS[k].category, default: fresh(SPECS[k].default) };
  return out as Record<SyncedSettingKey, { category: string; default: unknown }>;
}

export type Checked = { ok: true; value: unknown } | { ok: false; error: string; found?: string };

/** The JSON type of a value, for diagnostics that must not carry the value. */
export function typeOf(raw: unknown): string {
  return raw === null ? 'null' : Array.isArray(raw) ? 'array' : typeof raw;
}

const numeric = (raw: unknown): number | undefined => {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  // Numeric text (a YAML/hand-edited "30") counts as its number.
  if (typeof raw === 'string' && raw.trim() !== '') { const n = Number(raw); return Number.isFinite(n) ? n : undefined; }
  return undefined;
};

function check(key: string, raw: unknown, write: boolean): Checked {
  const spec = specOf(key);
  if (!spec) return { ok: false, error: `unknown setting ${key}` };
  const t = spec.type;
  const bad = (what: string, found = typeOf(raw)): Checked => ({ ok: false, error: `expected ${what} for ${key}; got ${JSON.stringify(raw) ?? typeof raw}`, found });
  switch (t.kind) {
    case 'boolean':
      return typeof raw === 'boolean' ? { ok: true, value: raw } : bad('boolean');
    case 'number': {
      const n = numeric(raw);
      const range = `number${t.min != null ? ` >= ${t.min}` : ''}${t.max != null ? ` <= ${t.max}` : ''}`;
      if (n === undefined) return bad(range);
      if ((t.min != null && n < t.min) || (t.max != null && n > t.max)) return bad(range, 'number out of range');
      return { ok: true, value: n };
    }
    case 'enum':
      if (typeof raw === 'string' && t.values.includes(raw)) return { ok: true, value: raw };
      return bad(t.values.join(' | '), typeof raw === 'string' ? 'string not allowed' : typeOf(raw));
    case 'string': {
      if (typeof raw !== 'string') return bad('string');
      const text = t.trim ? raw.trim() : raw;
      // Lengths are a write-side limit; a stored value is judged by type only.
      if (write && t.maxLength != null && text.length > t.maxLength) return { ok: false, error: `${key} exceeds ${t.maxLength} characters` };
      return { ok: true, value: write ? text : raw };
    }
    case 'hotkey':
    case 'jsonText':
      return typeof raw === 'string' ? { ok: true, value: raw } : bad('string');
    case 'stringList': {
      if (!Array.isArray(raw) || raw.some(n => typeof n !== 'string')) return bad('list of strings');
      if (!write) return { ok: true, value: raw };
      if ((t.maxItems != null && raw.length > t.maxItems)
          || raw.some(n => !n.trim() || (t.itemMaxLength != null && n.length > t.itemMaxLength))) {
        return { ok: false, error: `expected up to ${t.maxItems} names of 1–${t.itemMaxLength} characters for ${key}` };
      }
      return { ok: true, value: raw.map(n => n.trim()) };
    }
    case 'stringMap':
      return raw && typeof raw === 'object' && !Array.isArray(raw) && Object.values(raw).every(v => typeof v === 'string')
        ? { ok: true, value: raw } : bad('map of strings');
  }
}

/** Write-side check (proxy): the value to store, or why it is refused.
 *  Trims where the type says so; numeric text becomes its number. */
export function validateSetting(key: string, raw: unknown): Checked { return check(key, raw, true); }

/** Read-side check (client): a stored value if its shape is right (numeric
 *  text becomes its number), else a fresh copy of the key's default. Never
 *  transforms a valid value otherwise. `onInvalid` hears about a fallback
 *  with the key and the TYPE found (never the value, which may be private). */
export function readSetting(key: string, raw: unknown, onInvalid?: (key: string, found: string) => void): unknown {
  const r = check(key, raw, false);
  if (r.ok) return r.value;
  const spec = specOf(key);
  if (spec && onInvalid) onInvalid(key, (r as { found?: string }).found ?? typeOf(raw));
  return spec ? fresh(spec.default) : undefined;
}

/** Is `raw` a usable stored value for `key`? */
export function isValidStored(key: string, raw: unknown): boolean { return check(key, raw, false).ok; }
