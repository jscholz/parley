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
}

/** One kind of speech service (speech to text, text to speech, live voice)
 *  and the providers the server says can fill it. */
export interface SpeechSlot {
  id: string;
  label: string;
  status: 'ready' | 'missing' | 'unavailable';
  provider?: string;
  provider_label?: string;
  options: SetupOption[];
}

export interface SpeechStatus {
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
  /** Option id currently serving this group, when the group is a slot. */
  connected?: string;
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
export function collectValues(option: SetupOption, raw: Record<string, string>): { values: Record<string, string>; missing: SetupField | null } {
  const values: Record<string, string> = {};
  let missing: SetupField | null = null;
  for (const f of option.fields) {
    const v = (raw[f.name] ?? '').trim();
    if (v) values[f.name] = v;
    else if (f.required && !missing) missing = f;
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
    ...(sl.status === 'ready' && sl.provider ? { connected: sl.provider } : {}),
  }));
}

/** True when at least one speech slot has a provider. */
export function speechConnected(speech: SpeechStatus | null | undefined): boolean {
  return speechSlots(speech).some((sl) => sl.status === 'ready');
}

/** "Speech to text: Deepgram · Text to speech: Deepgram"; '' when nothing is connected. */
export function speechSummary(speech: SpeechStatus | null | undefined): string {
  return speechSlots(speech).filter((sl) => sl.status === 'ready')
    .map((sl) => `${sl.label}: ${sl.provider_label || sl.provider || 'on'}`).join(' · ');
}

/** "speech to text and text to speech" for the given slot ids. */
export function slotNames(speech: SpeechStatus | null | undefined, ids: string[]): string {
  const names = speechSlots(speech).filter((sl) => ids.includes(sl.id)).map((sl) => (sl.label || sl.id).toLowerCase());
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
