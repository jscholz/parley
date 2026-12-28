/**
 * @fileoverview Background work presence — the pure half.
 *
 * The agent can hand work to background sub-agents and end its turn; the
 * upstream then reports, per chat, what is still running (`background`
 * envelope, also `background` on each drawer-list row for late joiners —
 * docs/ABSTRACT_AGENT_PROTOCOL.md §background). This module holds the
 * decisions with no DOM and no clock reads (every `now` is explicit), so
 * it is unit-tested without timers:
 *
 *   - `reduceBackground`: envelope / list snapshot → per-chat state, with
 *     ordering (`ts`), replay and ttl rules;
 *   - `markFor`: the ONE mark a chat shows (foreground beats background
 *     beats nothing; unread rides alongside);
 *   - label / count / elapsed formatting shared by the drawer row, the
 *     transcript live line and Activity's Running group.
 *
 * Defaults the owner left open live here as one-liners (see BG_DEFAULTS).
 */
import type { BackgroundUnit, BackgroundChild } from '../../proxy/parley/contract/envelopes.ts';
export type { BackgroundUnit, BackgroundChild };

/** Owner-open choices, each a one-line change. */
export const BG_DEFAULTS = {
  /** The drawer/brand count = sub-agents (true) or units (false). */
  countAgents: true,
  /** A child idle for less than this reads "active now". */
  activeWithinS: 3,
};

/** Fallback lifetime for state with no ttl (a list row). */
export const DEFAULT_TTL_S = 45;

/** A unit as the client keeps it: `startedLocal` is the hand-off time on
 *  THIS device's clock, derived from the sender's `age_s` at receipt — the
 *  only clock comparison is local now − local receipt. */
export type ClientUnit = BackgroundUnit & { startedLocal: number };

export interface ChatBackground {
  /** Empty = a tombstone: the chat cleared at `ts` / `receivedAt`, kept
   *  until `expiresAt` so an older envelope or a list response that was
   *  already in flight cannot bring the finished work back. */
  units: ClientUnit[];
  /** Sender clock (epoch s) of the envelope applied; null = from a list row.
   *  Only ever compared with another sender `ts`. */
  ts: number | null;
  /** Local ms after which the state lapses. */
  expiresAt: number;
  /** Local ms the state was applied. */
  receivedAt: number;
  /** What a subscriber would see (labels, counts, tools, idle buckets);
   *  an update with the same key changes nothing on screen. */
  key: string;
}

export type BackgroundState = ReadonlyMap<string, ChatBackground>;

export interface BackgroundEnvelopeLike {
  chat_id: string;
  ts?: number;
  ttl_s?: number;
  units?: unknown;
  _replay?: boolean;
}

const LIVE = new Set(['running', 'stalling', 'finalizing']);

function cleanUnits(raw: unknown, now: number, ts: number | null): ClientUnit[] {
  if (!Array.isArray(raw)) return [];
  const out: ClientUnit[] = [];
  for (const u of raw) {
    if (!u || typeof u !== 'object') continue;
    const x = u as Record<string, unknown>;
    if (typeof x.id !== 'string' || !x.id) continue;
    const status = typeof x.status === 'string' && LIVE.has(x.status) ? x.status as BackgroundUnit['status'] : 'running';
    const children = Array.isArray(x.children)
      ? (x.children as unknown[]).filter((c): c is BackgroundChild => !!c && typeof c === 'object')
        .map((c) => ({
          ...(typeof c.id === 'string' ? { id: c.id } : {}),
          label: typeof c.label === 'string' ? c.label : 'Sub-agent',
          api_calls: Number.isFinite(c.api_calls) ? Number(c.api_calls) : 0,
          ...(typeof c.tool === 'string' && c.tool ? { tool: c.tool } : {}),
          ...(Number.isFinite(c.idle_s) ? { idle_s: Number(c.idle_s) } : {}),
        }))
      : [];
    const startedAt = Number.isFinite(x.started_at) ? Number(x.started_at) : 0;
    // Age on the sender's clock: its own `age_s`, else sender ts − sender
    // started_at; never the receiver's clock against the sender's.
    const age = Number.isFinite(x.age_s) ? Math.max(0, Number(x.age_s))
      : ts !== null && startedAt ? Math.max(0, ts - startedAt) : 0;
    out.push({
      id: x.id,
      kind: 'delegation',
      label: typeof x.label === 'string' && x.label ? x.label : 'Background work',
      ...(typeof x.role === 'string' ? { role: x.role } : {}),
      status,
      started_at: startedAt,
      age_s: age,
      ...(Number.isFinite(x.idle_s) ? { idle_s: Number(x.idle_s) } : {}),
      children,
      stoppable: x.stoppable === true,
      startedLocal: now - age * 1000,
    });
  }
  return out;
}

/** Idle seconds as the words show them ("active now", "5 s ago" in 10 s
 *  steps, minutes after that) — finer changes are not a visible change. */
function idleBucket(s: number | undefined): string {
  if (s === undefined) return '-';
  if (s < BG_DEFAULTS.activeWithinS) return 'a';
  if (s < 60) return `s${Math.floor(s / 10)}`;
  return `m${Math.round(s / 60)}`;
}

export function unitsKey(units: readonly BackgroundUnit[]): string {
  return JSON.stringify(units.map((u) => [u.id, u.label, u.role ?? '', u.status, u.stoppable,
    u.status === 'stalling' ? idleBucket(u.idle_s) : '',
    u.children.map((c) => [c.id ?? '', c.label, c.api_calls, c.tool ?? '', idleBucket(c.idle_s)])]));
}

/** True when two states would put the same thing on screen. */
export function sameView(a: ChatBackground | undefined, b: ChatBackground | undefined): boolean {
  const la = !!a && a.units.length > 0;
  const lb = !!b && b.units.length > 0;
  if (la !== lb) return false;
  return !la || a!.key === b!.key;
}

function entry(units: ClientUnit[], ts: number | null, now: number, ttlS: number): ChatBackground {
  return { units, ts, receivedAt: now, expiresAt: now + ttlS * 1000, key: units.length ? unitsKey(units) : '' };
}

/** Apply one `background` envelope. Returns the SAME map when it is
 *  ignored (stale by `ts`, or a replay). */
export function applyEnvelope(state: BackgroundState, env: BackgroundEnvelopeLike, now: number): BackgroundState {
  const chat = env.chat_id;
  if (!chat) return state;
  // Live-only by contract; a replay is history, and the list refresh that
  // follows a reconnect carries the current state.
  if (env._replay === true) return state;
  const ts = Number.isFinite(env.ts) ? Number(env.ts) : null;
  const ttl = Number.isFinite(env.ttl_s) && Number(env.ttl_s) > 0 ? Number(env.ttl_s) : DEFAULT_TTL_S;
  const prev = state.get(chat);
  // Ordering: sender ts against sender ts only; a tombstone keeps its ts.
  if (prev && prev.ts !== null && ts !== null && ts < prev.ts) return state;
  const units = cleanUnits(env.units, now, ts);
  if (!units.length && !prev) return state;
  const next = new Map(state);
  next.set(chat, entry(units, ts, now, ttl));
  return next;
}

/** Apply a drawer-list snapshot taken at `fetchStartedAt` (local ms):
 *  chats listed with units get them, chats listed without clear — unless
 *  anything for that chat (an update OR a clear) landed after the fetch
 *  started; that is newer than the list. */
export function applyList(
  state: BackgroundState,
  rows: ReadonlyArray<{ chat_id: string; background?: unknown }>,
  fetchStartedAt: number,
  now: number,
): BackgroundState {
  let next: Map<string, ChatBackground> | null = null;
  const edit = () => (next ??= new Map(state));
  for (const row of rows) {
    if (!row || typeof row.chat_id !== 'string') continue;
    const prev = state.get(row.chat_id);
    if (prev && prev.receivedAt > fetchStartedAt) continue;
    const units = cleanUnits(row.background, now, null);
    // A row without age_s cannot date the unit; keep what we knew of it.
    const raw = Array.isArray(row.background) ? row.background as Array<Record<string, unknown>> : [];
    for (const u of units) {
      const r = raw.find((x) => x && x.id === u.id);
      const known = prev?.units.find((p) => p.id === u.id);
      if (known && !(r && Number.isFinite(r.age_s))) { u.startedLocal = known.startedLocal; u.age_s = known.age_s; }
    }
    if (!units.length) {
      if (prev && prev.units.length) edit().set(row.chat_id, entry([], prev.ts, now, DEFAULT_TTL_S));
      continue;
    }
    edit().set(row.chat_id, entry(units, prev?.ts ?? null, now, DEFAULT_TTL_S));
  }
  return next ?? state;
}

/** Forget a chat (deleted): a tombstone, so nothing in flight revives it. */
export function clearChat(state: BackgroundState, chatId: string, now: number): BackgroundState {
  const prev = state.get(chatId);
  if (!prev || !prev.units.length) return state;
  const next = new Map(state);
  next.set(chatId, entry([], prev.ts, now, DEFAULT_TTL_S));
  return next;
}

/** Drop lapsed chats (no word from the sender for ttl) and old tombstones. */
export function expire(state: BackgroundState, now: number): BackgroundState {
  let next: Map<string, ChatBackground> | null = null;
  for (const [chat, s] of state) if (s.expiresAt <= now) (next ??= new Map(state)).delete(chat);
  return next ?? state;
}

export function unitsOf(state: BackgroundState, chatId: string, now: number): ClientUnit[] {
  const s = state.get(chatId);
  return s && s.expiresAt > now ? s.units : [];
}

/** Stop-control failure → words. A 404 is "nothing running" only when the
 *  agent said so; any other 404 / 501 means it cannot stop background work. */
export function stopErrorText(status: number, error?: string): string {
  if (status === 404 && error === 'nothing_running') return 'Nothing is running there any more.';
  if (status === 404 || status === 501) return 'This agent cannot stop background work.';
  return 'Could not stop the background work.';
}

// ── the one mark ─────────────────────────────────────────────────────

export type MarkKind = 'fg' | 'bg' | null;

export interface MarkState {
  /** Which mark shows: a foreground turn beats background work. */
  kind: MarkKind;
  /** Background count shown beside the bg mark (0 = none). */
  count: number;
  /** All background units are stalling: the bg mark is dimmed and still. */
  quiet: boolean;
  /** The unread chip still shows (after the mark). */
  unread: number;
  label: string;
}

export function agentCount(units: readonly BackgroundUnit[]): number {
  if (!BG_DEFAULTS.countAgents) return units.length;
  return units.reduce((n, u) => n + Math.max(1, u.children.length), 0);
}

export function markFor(foreground: boolean, units: readonly BackgroundUnit[], unread: number): MarkState {
  const count = agentCount(units);
  const quiet = units.length > 0 && units.every((u) => u.status === 'stalling');
  if (foreground) return { kind: 'fg', count: 0, quiet: false, unread, label: 'Working' };
  if (units.length) {
    return { kind: 'bg', count, quiet, unread,
      label: `${count} background agent${count === 1 ? '' : 's'} ${quiet ? 'quiet' : 'working'}` };
  }
  return { kind: null, count: 0, quiet: false, unread, label: '' };
}

/** The agent as a whole (brand mark): the strongest state anywhere. */
export function strongestKind(kinds: Iterable<MarkKind>): MarkKind {
  let best: MarkKind = null;
  for (const k of kinds) {
    if (k === 'fg') return 'fg';
    if (k === 'bg') best = 'bg';
  }
  return best;
}

// ── words ────────────────────────────────────────────────────────────

/** "4 min", "<1 min", "1 h 5 min" — coarse on purpose (it ticks every 30 s).
 *  `startedLocalMs` is on this device's clock (ClientUnit.startedLocal). */
export function formatElapsed(startedLocalMs: number, now: number): string {
  if (!startedLocalMs) return '';
  const min = Math.floor(Math.max(0, now - startedLocalMs) / 60_000);
  if (min < 1) return '<1 min';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

function ago(s: number): string {
  if (s < 60) return `${Math.round(s)} s ago`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

/** "quiet 3 min" for a stalling unit. */
export function quietText(idleS: number | undefined): string {
  const m = Math.max(1, Math.round((idleS ?? 0) / 60));
  return `quiet ${m} min`;
}

/** One sub-agent's state line: "27 calls · web_search · active now". */
export function childMeta(c: BackgroundChild, unitStatus: BackgroundUnit['status']): string {
  const parts: string[] = [];
  if (c.api_calls > 0) parts.push(`${c.api_calls} call${c.api_calls === 1 ? '' : 's'}`);
  if (unitStatus === 'stalling') {
    parts.push(quietText(c.idle_s));
    return parts.join(' · ');
  }
  const idle = c.idle_s;
  if (idle === undefined || idle < BG_DEFAULTS.activeWithinS) {
    if (c.tool) parts.push(c.tool);
    parts.push(unitStatus === 'finalizing' ? 'finishing' : 'active now');
  } else {
    parts.push('between steps', ago(idle));
  }
  return parts.join(' · ');
}

/** Lower-case the first letter for mid-sentence use, unless it opens an
 *  acronym ("PDF exports" stays). */
export function midSentence(label: string): string {
  if (!label) return label;
  if (/^[A-Z]{2}/.test(label)) return label;
  return label.charAt(0).toLowerCase() + label.slice(1);
}

export function totalCalls(units: readonly BackgroundUnit[]): number {
  return units.reduce((n, u) => n + u.children.reduce((m, c) => m + (c.api_calls || 0), 0), 0);
}

/** Earliest hand-off on this device's clock (ms), 0 when unknown. */
export function earliestStart(units: readonly ClientUnit[]): number {
  let t = 0;
  for (const u of units) if (u.startedLocal && (!t || u.startedLocal < t)) t = u.startedLocal;
  return t;
}

export interface LiveLineText {
  /** "2 agents working" (bold part). */
  head: string;
  /** "evidence hunt" or "evidence hunt and 1 more". */
  label: string;
  /** "43 calls" or '' when nothing counted yet. */
  calls: string;
  quiet: boolean;
}

/** The transcript live line's words, minus the elapsed time (ticked
 *  separately from `earliestStart`). */
export function liveLineText(units: readonly BackgroundUnit[]): LiveLineText {
  const n = agentCount(units);
  const quiet = units.length > 0 && units.every((u) => u.status === 'stalling');
  const noun = BG_DEFAULTS.countAgents ? 'agent' : 'task';
  const head = `${n} ${noun}${n === 1 ? '' : 's'} ${quiet ? 'quiet' : 'working'}`;
  const first = units[0] ? midSentence(units[0].label) : '';
  const label = units.length > 1 ? `${first} and ${units.length - 1} more` : first;
  const c = totalCalls(units);
  return { head, label, calls: c > 0 ? `${c} call${c === 1 ? '' : 's'}` : '', quiet };
}

/** Activity group sub-line for a unit: "Chat title · 2 agents · 4 min". */
export function unitSubline(u: ClientUnit, chatTitle: string, now: number): string {
  const n = Math.max(1, u.children.length);
  const parts = [chatTitle, `${n} agent${n === 1 ? '' : 's'}`];
  parts.push(u.status === 'stalling' ? quietText(u.idle_s) : formatElapsed(u.startedLocal, now));
  return parts.filter(Boolean).join(' · ');
}
