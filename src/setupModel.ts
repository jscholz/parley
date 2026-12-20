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
  /** Memory: the server's recommendation for this machine (a GPU it can use → the GPU option). */
  recommended?: boolean;
  /** Memory: the dimensions this option stores. */
  dims?: number;
}

/** One way the Parley box can embed memories, the bank, and a change in
 *  progress — the `memory` part of the status document (the box's embedding
 *  tool declares it: docker/rootfs/opt/parley-box/memory/embeddings.py). */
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
