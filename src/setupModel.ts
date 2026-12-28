/**
 * @fileoverview The setup wizard's data model and pure decisions — no DOM,
 * so the node suite can test them (src/setupModel.test.ts). The wizard
 * (src/setupWizard.ts) renders what the status document says:
 * docs/ABSTRACT_AGENT_PROTOCOL.md "Optional setup extension".
 */

export interface SetupField {
  name: string;
  label: string;
  type: 'secret' | 'text' | 'url';
  required: boolean;
  placeholder?: string;
  help_url?: string;
}

export interface SetupOption {
  id: string;
  group?: string;
  label: string;
  description?: string;
  kind: 'api-key' | 'device-code' | 'endpoint';
  fields: SetupField[];
  default_model?: string;
  model_choices?: string[];
  /** false = declared but not usable yet: shown disabled, never opened. */
  available?: boolean;
  /** One quiet line: what the option covers, or why it is unavailable. */
  note?: string;
  /** What the option cannot do, in the server's words. */
  caveats?: string[];
  capabilities?: string[];
  /** Speech: `current` = the audio service runs it now; `pending` = saved,
   *  starts at the next restart; null/absent = not this slot's choice. */
  state?: 'current' | 'pending' | null;
  /** Speech: its key is already saved, so it can be chosen with no typing. */
  key_saved?: boolean;
  /** Ready-made values for a form (e.g. a hosted server's address). */
  presets?: SetupPreset[];
  /** The live voice slot: a "Test connection" button applies (the audio bridge tries the server). */
  testable?: boolean;
  /** Memory: the server's recommendation for this machine (a GPU it can use → the GPU option). */
  recommended?: boolean;
  /** Memory: the dimensions this option stores. */
  dims?: number;
}

/** One way the Parley box can embed memories, the bank, and a change in
 *  progress — the `memory` part of the status document (the box's embedding
 *  tool declares it: embeddings.py). */
export interface MemorySpecView { option: string; label: string; model?: string; dims?: number; base_url?: string }
export interface MemoryJob {
  id?: string;
  phase: 'queued' | 'download' | 'starting' | 'staging' | 'swapping' | 'done' | 'failed' | 'cancelled';
  mode?: 'switch' | 'keep' | 'reindex';
  target?: MemorySpecView | null;
  previous?: MemorySpecView | null;
  progress?: { done?: number; total?: number; rate?: number; bytes?: number; bytes_total?: number; bytes_rate?: number };
  eta_s?: number;
  error?: string | null;
  message?: string | null;
  finished_at?: number | null;
}
export interface MemoryStatus {
  available?: boolean;
  enabled?: boolean;
  managed_by_env?: boolean;
  active?: MemorySpecView | null;
  bank?: { memories?: number | null; dims?: number | null; mismatch?: boolean; error?: string } | null;
  job?: MemoryJob | null;
  gpu?: { visible?: boolean; usable?: boolean; name?: string | null; detail?: string } | null;
  warning?: string;
  options: SetupOption[];
}
export interface MemoryConfirm {
  kind: 'reindex' | 'adopt';
  message: string;
  /** Server-issued; the decision request echoes it (the box refuses a decision without it). */
  confirm?: string;
  count?: number;
  eta_s?: number;
  actions: Array<{ id: 'keep' | 'rebuild'; label: string; primary?: boolean }>;
}

export interface SetupPreset {
  id: string;
  label: string;
  values: Record<string, string>;
  /** Field names that become required with this preset. */
  requires?: string[];
  help_url?: string;
  /** Field → placeholder while this preset is chosen (an address only the user knows). */
  placeholders?: Record<string, string>;
  /** Field → the values to pick from while this preset is chosen ('' = the server's default). */
  choices?: Record<string, Array<{ id: string; label: string }>>;
}

/** What the audio bridge found when it tried a live voice server
 *  (POST /api/parley/setup/speech/test; audio-bridge/live_test.py). */
export interface LiveTestResult {
  state: 'reachable' | 'busy' | 'refused' | 'unreachable' | 'failed' | 'not_configured';
  detail?: string;
  server?: string;
  checks?: { reachable: boolean | null; session: boolean | null; audio: { ok: boolean; ms: number | null; event: string | null } | null };
  health?: { ready: boolean; busy: boolean; conversations?: number; max_conversations?: number } | null;
}

/** The preset whose non-empty values `current` holds, if exactly one does. */
export function presetMatching(all: readonly SetupPreset[], current: Record<string, string>): SetupPreset | null {
  const hits = all.filter((p) => {
    const set = Object.entries(p.values || {}).filter(([, v]) => v);
    return set.length > 0 && set.every(([k, v]) => (current[k] || '').trim() === v);
  });
  return hits.length === 1 ? hits[0] : null;
}

/** The form's values after a preset button is pressed (duplex #3). The
 *  preset's own values are filled in, as before. When the preset CHANGES
 *  (another server), every secret is emptied — a key typed for one server
 *  must never be sent to another, by Test connection or by Save — and a
 *  value picked from the old preset's list (a voice) that the new one does
 *  not offer is emptied too. Pressing the same preset again keeps what was
 *  typed. Before any preset was pressed, the one whose non-empty values the
 *  form already holds (of `all`) is the one being left. Pure. */
export function valuesForPreset(
  fields: readonly SetupField[], prev: SetupPreset | null, next: SetupPreset, current: Record<string, string>,
  all: readonly SetupPreset[] = [],
): Record<string, string> {
  const out: Record<string, string> = { ...current };
  const from = prev ?? presetMatching(all, current);
  if (from && from.id !== next.id) {
    for (const f of fields) {
      if (f.type === 'secret') out[f.name] = '';
      const oldChoices = from.choices?.[f.name];
      if (oldChoices && out[f.name]) {
        const offered = (next.choices?.[f.name] || []).some((c) => c.id === out[f.name]);
        if (!offered) out[f.name] = '';
      }
    }
  }
  for (const [name, value] of Object.entries(next.values || {})) out[name] = value;
  return out;
}

export interface LiveTestView {
  tone: 'ok' | 'warn' | 'error' | 'info';
  headline: string;
  lines: Array<{ ok: boolean | null; text: string }>;
}

/** The compact result a Test connection shows: one word for where things
 *  stand (Reachable / Busy / Unreachable / Key refused), then a line per
 *  check. Pure. */
export function liveTestView(r: LiveTestResult): LiveTestView {
  const lines: LiveTestView['lines'] = [];
  const c = r.checks;
  const h = r.health;
  const capacity = h && Number.isInteger(h.max_conversations)
    ? `${h.conversations ?? 0} of ${h.max_conversations} call${h.max_conversations === 1 ? '' : 's'} in use`
    : '';
  if (r.state === 'not_configured') return { tone: 'info', headline: 'Nothing to test yet', lines: [{ ok: null, text: 'Enter the server URL first.' }] };
  if (r.state === 'busy') {
    lines.push({ ok: true, text: 'The server answers' });
    if (capacity) lines.push({ ok: false, text: capacity });
    if (h && h.ready === false) lines.push({ ok: false, text: 'Still starting' });
    return { tone: 'warn', headline: 'Busy', lines: lines.concat(r.detail ? [{ ok: null, text: r.detail }] : []) };
  }
  if (r.state === 'refused') return { tone: 'error', headline: 'Key refused', lines: [{ ok: true, text: 'The server answers' }, { ok: false, text: r.detail || 'It did not accept the key.' }] };
  if (r.state === 'unreachable') {
    if (c?.reachable) lines.push({ ok: true, text: 'The server answers' });
    if (c?.session === false) lines.push({ ok: false, text: 'The session did not start' });
    lines.push({ ok: false, text: r.detail || 'The audio service could not reach it.' });
    return { tone: 'error', headline: 'Unreachable', lines };
  }
  if (r.state === 'failed') {
    // Connected and configured, then the server rejected the audio (or
    // dropped the connection): NOT a working setup (duplex #9).
    lines.push({ ok: true, text: 'The server answers' });
    lines.push({ ok: c?.session === true, text: c?.session === true ? 'Session started' : 'The session did not start' });
    lines.push({ ok: false, text: r.detail || 'The server did not accept the test audio.' });
    return { tone: 'error', headline: 'Audio failed', lines };
  }
  lines.push({ ok: true, text: 'Reachable from the audio service' });
  lines.push({ ok: c?.session === true, text: c?.session === true ? 'Session started' : 'The session did not start' });
  if (c?.audio?.ok) lines.push({ ok: true, text: `Audio round trip ${((c.audio.ms ?? 0) / 1000).toFixed(1)} s` });
  else lines.push({ ok: null, text: 'No reaction to the test sound (a model may wait for real words)' });
  if (capacity) lines.push({ ok: null, text: capacity });
  return { tone: 'ok', headline: 'Reachable', lines };
}

/** One kind of speech service (speech to text, text to speech, live voice)
 *  and the providers the server says can fill it. */
export interface SpeechSlot {
  id: string;
  label: string;
  status: 'ready' | 'pending' | 'missing' | 'unavailable';
  provider?: string;
  provider_label?: string;
  /** Saved, but the audio service has not restarted into it yet. */
  pending?: { provider: string; provider_label?: string };
  /** One line on how to use the slot once it is on. */
  usage?: string;
  options: SetupOption[];
}

export interface SpeechStatus {
  /** `fallback`: the audio service did not answer; a built-in minimum is shown. */
  source?: 'bridge' | 'fallback';
  detail?: string;
  slots: SpeechSlot[];
  restart_required?: boolean;
}

export interface SlotState {
  status: 'ready' | 'missing' | 'error';
  provider?: string;
  provider_label?: string;
  model?: string | null;
  detail?: string;
  /** Chat model `missing`, but this configured fallback route can answer (so no wizard). */
  fallback?: { provider: string; provider_label?: string; model: string };
}

export interface SetupStatus {
  needs_setup?: boolean;
  needsSetup?: boolean;
  source?: 'agent' | 'stub' | 'none';
  chat?: SlotState | null;
  options?: SetupOption[];
  speech?: SpeechStatus | null;
  restart_required?: boolean;
  memory?: MemoryStatus | null;
}

export interface SetupFlow {
  flow_id: string | null;
  kind?: string;
  option_id?: string;
  status: 'starting' | 'waiting' | 'verifying' | 'done' | 'error' | 'cancelled';
  message?: string;
  error?: string;
  verification_url?: string;
  user_code?: string;
  expires_at?: number;
  /** The server needs a decision before it goes on (memory: re-index, or keep vectors). */
  confirm?: MemoryConfirm;
}

export function statusNeedsSetup(s: SetupStatus | null | undefined): boolean {
  if (!s) return false;
  return (s.needs_setup ?? s.needsSetup) === true;
}

export function flowSettled(f: SetupFlow): boolean {
  return f.status === 'done' || f.status === 'error' || f.status === 'cancelled';
}

const GROUP_TITLES: Record<string, string> = {
  key: 'Pay as you go key',
  subscription: 'Sign in with a subscription',
  'self-hosted': 'Self-hosted',
};
const GROUP_ORDER = ['key', 'subscription', 'self-hosted'];

export interface OptionGroup {
  id: string;
  title: string;
  options: SetupOption[];
  /** Shown under the title once the group's slot is on. */
  usage?: string;
}

/** Options grouped for the picker. Known groups come first in a fixed
 *  order; a group this build has never heard of still renders, under its
 *  own name, after them (a backend may add one). */
export function groupOptions(options: SetupOption[] | undefined): OptionGroup[] {
  const by = new Map<string, SetupOption[]>();
  for (const o of options || []) {
    if (!o || typeof o.id !== 'string' || !Array.isArray(o.fields)) continue;
    const g = typeof o.group === 'string' && o.group ? o.group : 'other';
    if (!by.has(g)) by.set(g, []);
    by.get(g)!.push(o);
  }
  const ids = [...GROUP_ORDER.filter((g) => by.has(g)), ...[...by.keys()].filter((g) => !GROUP_ORDER.includes(g))];
  return ids.map((id) => ({ id, title: GROUP_TITLES[id] || id.replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase()), options: by.get(id)! }));
}

/** "ChatGPT · gpt-6-astra" for a slot; '' when nothing is connected. */
export function slotSummary(slot: SlotState | null | undefined): string {
  if (!slot || slot.status === 'missing') return '';
  const parts = [slot.provider_label || slot.provider || '', slot.model || ''].filter(Boolean);
  return parts.join(' · ');
}

/** mm:ss until `expiresAt` (epoch seconds); '' once past or unknown. */
export function countdown(expiresAt: number | undefined, nowMs: number): string {
  if (!expiresAt || !Number.isFinite(expiresAt)) return '';
  const left = Math.floor(expiresAt - nowMs / 1000);
  if (left <= 0) return '';
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}

export type NotificationState = 'ask' | 'on' | 'ios-install' | 'blocked' | 'unsupported';

export interface NotificationEnv {
  nativePush: boolean;
  ios: boolean;
  standalone: boolean;
  supported: boolean;
  permission: 'granted' | 'denied' | 'default' | 'unavailable';
  subscribed: boolean;
}

/** What the notifications step should show. An iPhone browser tab cannot
 *  subscribe at all (Web Push exists only for a Home Screen app), so it
 *  gets the explanation instead of a button that could never work. */
export function notificationState(env: NotificationEnv): NotificationState {
  if (env.nativePush) return env.subscribed ? 'on' : 'ask';
  if (env.ios && !env.standalone) return 'ios-install';
  if (!env.supported) return 'unsupported';
  if (env.permission === 'denied') return 'blocked';
  if (env.subscribed && env.permission === 'granted') return 'on';
  return 'ask';
}

export function isIos(ua: string, platform: string, maxTouchPoints: number): boolean {
  return /iPad|iPhone|iPod/.test(ua) || (platform === 'MacIntel' && maxTouchPoints > 1);
}

/** Values to send for an option: trimmed, empty ones dropped. Returns the
 *  first required field left empty, so the form can point at it. */
export function collectValues(
  option: SetupOption, raw: Record<string, string>, required?: Set<string>,
): { values: Record<string, string>; missing: SetupField | null } {
  const values: Record<string, string> = {};
  let missing: SetupField | null = null;
  for (const f of option.fields) {
    const v = (raw[f.name] ?? '').trim();
    if (v) values[f.name] = v;
    else if ((required ? required.has(f.name) : f.required) && !missing) missing = f;
  }
  return { values, missing };
}

function speechSlots(speech: SpeechStatus | null | undefined): SpeechSlot[] {
  return Array.isArray(speech?.slots) ? speech!.slots.filter((sl) => sl && typeof sl.id === 'string' && Array.isArray(sl.options)) : [];
}

/** The speech slots as picker groups, in the server's order. */
export function speechGroups(speech: SpeechStatus | null | undefined): OptionGroup[] {
  return speechSlots(speech).map((sl) => ({
    id: sl.id, title: sl.label || sl.id,
    options: sl.options.filter((o) => o && typeof o.id === 'string' && Array.isArray(o.fields)),
    ...(sl.usage && (sl.status === 'ready' || sl.status === 'pending') ? { usage: sl.usage } : {}),
  }));
}

/** True when at least one speech slot has a provider (running or saved). */
export function speechConnected(speech: SpeechStatus | null | undefined): boolean {
  return speechSlots(speech).some((sl) => sl.status === 'ready' || sl.status === 'pending');
}

/** One phrase per slot, each truthful about its own provider:
 *  "Speech to text: Deepgram · Text to speech: ElevenLabs · Live voice: off".
 *  '' when nothing at all is connected. */
export function speechSummary(speech: SpeechStatus | null | undefined): string {
  const slots = speechSlots(speech);
  if (!slots.some((sl) => sl.status === 'ready' || sl.status === 'pending')) return '';
  return slots.map((sl) => {
    const what = sl.status === 'pending' ? `${sl.pending?.provider_label || sl.pending?.provider || 'saved'} (after restart)`
      : sl.status === 'ready' ? (sl.provider_label || sl.provider || 'on')
      : 'off';
    return `${sl.label}: ${what}`;
  }).join(' · ');
}

/** Field names an option needs filled in, given the preset in use. */
export function requiredFields(option: SetupOption, preset: SetupPreset | null): Set<string> {
  const out = new Set(option.fields.filter((f) => f.required).map((f) => f.name));
  for (const name of preset?.requires || []) if (option.fields.some((f) => f.name === name)) out.add(name);
  return out;
}

// ── memory (the Parley box) ──────────────────────────────────────────

const MEMORY_GROUPS: Array<[string, string]> = [
  ['this-computer', 'On this computer'],
  ['elsewhere', 'Your own server'],
  ['cloud', 'A cloud key'],
];

/** The memory options as picker groups: this computer, your server, a cloud key. */
export function memoryGroups(memory: MemoryStatus | null | undefined): OptionGroup[] {
  const opts = Array.isArray(memory?.options) ? memory!.options.filter((o) => o && typeof o.id === 'string' && Array.isArray(o.fields)) : [];
  const out: OptionGroup[] = [];
  const known = new Set(MEMORY_GROUPS.map(([id]) => id));
  for (const [id, title] of MEMORY_GROUPS) {
    const options = opts.filter((o) => (o.group || 'other') === id);
    if (options.length) out.push({ id, title, options });
  }
  const rest = opts.filter((o) => !known.has(o.group || 'other'));
  if (rest.length) out.push({ id: 'other', title: 'Other', options: rest });
  return out;
}

export function memoryJobActive(job: MemoryJob | null | undefined): boolean {
  return !!job && ['queued', 'download', 'starting', 'staging', 'swapping'].includes(job.phase);
}

/** "On this computer (CPU) · BAAI/bge-small-en-v1.5 · 384 dims". '' when unknown. */
export function memorySpecLine(spec: MemorySpecView | null | undefined): string {
  if (!spec) return '';
  return [spec.label, spec.model, spec.dims ? `${spec.dims} dims` : ''].filter(Boolean).join(' · ');
}

/** "about 3 minutes" — coarse on purpose. */
export function aboutDuration(seconds: number | undefined | null): string {
  if (seconds === undefined || seconds === null || !Number.isFinite(seconds)) return '';
  const s = Math.max(0, Math.round(seconds));
  if (s < 50) return 'under a minute';
  if (s < 90) return 'about a minute';
  if (s < 3600) return `about ${Math.round(s / 60)} minutes`;
  const h = s / 3600;
  return h < 10 ? `about ${h.toFixed(1)} hours` : `about ${Math.round(h)} hours`;
}

function gb(n: number | undefined): string { return `${((n || 0) / 1e9).toFixed(1)} GB`; }

/** One line for a change in progress or just finished; '' when there is none to show. */
export function memoryJobLine(job: MemoryJob | null | undefined, nowS: number): string {
  if (!job) return '';
  const to = job.target?.label || 'the new model';
  const p = job.progress || {};
  const left = job.eta_s !== undefined ? aboutDuration(job.eta_s) : '';
  const tail = left ? `, ${left} left` : '';
  switch (job.phase) {
    case 'queued': return `Starting the switch to ${to}…`;
    case 'download': {
      const pct = p.bytes_total ? Math.floor((100 * (p.bytes || 0)) / p.bytes_total) : 0;
      return `Downloading the model for ${to}: ${gb(p.bytes)} of ${gb(p.bytes_total)} (${pct}%)${tail}`;
    }
    case 'starting': return `Starting ${to}…`;
    case 'staging': {
      const pct = p.total ? Math.floor((100 * (p.done || 0)) / p.total) : 0;
      return `Re-indexing with ${to}: ${(p.done || 0).toLocaleString('en-US')} of ${(p.total || 0).toLocaleString('en-US')} memories (${pct}%)${tail}. Memory keeps working meanwhile.`;
    }
    case 'swapping': return `Switching memory over to ${to} (a short pause)…`;
    case 'failed':
      return job.finished_at && nowS - job.finished_at > 86_400 ? '' : `The switch to ${to} failed: ${job.error || 'unknown error'}. Memory still uses ${job.previous?.label || 'its previous model'}.`;
    case 'done':
      return job.finished_at && nowS - job.finished_at > 600 ? '' : (job.message || `Memory now uses ${to}.`);
    case 'cancelled':
      return job.finished_at && nowS - job.finished_at > 600 ? '' : `Cancelled; memory still uses ${job.previous?.label || 'its previous model'}.`;
    default: return '';
  }
}

/** 0..1 for a progress bar, or null when the phase has no measurable progress. */
export function memoryJobFraction(job: MemoryJob | null | undefined): number | null {
  if (!job) return null;
  const p = job.progress || {};
  if (job.phase === 'download' && p.bytes_total) return Math.min(1, (p.bytes || 0) / p.bytes_total);
  if (job.phase === 'staging' && p.total) return Math.min(1, (p.done || 0) / p.total);
  return null;
}

/** Settings › Agent › Memory's summary: the model in use, the bank, and any change in progress. */
export function memorySummary(memory: MemoryStatus | null | undefined, nowS: number): string {
  if (!memory) return '';
  const parts = [memorySpecLine(memory.active)];
  const n = memory.bank?.memories;
  if (typeof n === 'number') parts.push(`${n.toLocaleString('en-US')} ${n === 1 ? 'memory' : 'memories'}`);
  const line = parts.filter(Boolean).join(' · ');
  const job = memoryJobLine(memory.job, nowS);
  return job ? `${line}. ${job}` : line;
}

/** What the box's automatic backups do, in one honest phrase (review finding 15:
 *  the wizard and Settings said "Every night" even with PARLEY_BOX_BACKUPS=off). */
export function backupScheduleText(enabled: boolean, time?: string | null): string {
  if (!enabled) return 'Automatic backups are OFF on this box (PARLEY_BOX_BACKUPS=off)';
  return time ? `Every night at ${time}` : 'Every night';
}
