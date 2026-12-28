/**
 * @fileoverview Background work presence — per-chat client state.
 *
 * Ephemeral by design: nothing here is persisted. It is fed by the
 * `background` envelope (proxyClient) and the drawer list's `background`
 * field (late joiners), expires on its own ttl, and tells its subscribers
 * which chats changed. Pure decisions live in model.ts.
 */
import {
  applyEnvelope, applyList, expire, unitsOf, formatElapsed,
  type BackgroundEnvelopeLike, type BackgroundState, type BackgroundUnit,
} from './model.ts';
import { apiUrl } from '../apiBase.ts';

let state: BackgroundState = new Map();
const subscribers = new Set<(chatIds: ReadonlySet<string>) => void>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;
let tickTimer: ReturnType<typeof setInterval> | null = null;

/** Elapsed labels ("4 min") are coarse; refreshing them every 30 s is
 *  plenty and costs one text write per visible label. */
const ELAPSED_TICK_MS = 30_000;
const SWEEP_MS = 5_000;

function changedChats(prev: BackgroundState, next: BackgroundState): Set<string> {
  const out = new Set<string>();
  for (const k of prev.keys()) if (prev.get(k) !== next.get(k)) out.add(k);
  for (const k of next.keys()) if (prev.get(k) !== next.get(k)) out.add(k);
  return out;
}

function commit(next: BackgroundState): void {
  if (next === state) return;
  const changed = changedChats(state, next);
  state = next;
  armTimers();
  if (!changed.size) return;
  for (const fn of subscribers) {
    try { fn(changed); } catch (e) { console.error('[background] subscriber threw:', e); }
  }
}

function armTimers(): void {
  const live = state.size > 0;
  if (live && !sweepTimer) sweepTimer = setInterval(() => commit(expire(state, Date.now())), SWEEP_MS);
  if (!live && sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
  if (live && !tickTimer && typeof document !== 'undefined') tickTimer = setInterval(tickElapsed, ELAPSED_TICK_MS);
  if (!live && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
}

/** Rewrite every on-screen elapsed label in place (no re-render). */
export function tickElapsed(now: number = Date.now()): void {
  if (typeof document === 'undefined') return;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-bg-started]'))) {
    const t = formatElapsed(Number(el.dataset.bgStarted), now);
    if (el.textContent !== t) el.textContent = t;
  }
}

export function applyBackgroundEnvelope(env: BackgroundEnvelopeLike, now: number = Date.now()): void {
  commit(applyEnvelope(state, env, now));
}

export function applyBackgroundList(
  rows: ReadonlyArray<{ chat_id: string; background?: unknown }>, fetchStartedAt: number, now: number = Date.now(),
): void {
  commit(applyList(state, rows, fetchStartedAt, now));
}

export function backgroundUnits(chatId: string, now: number = Date.now()): BackgroundUnit[] {
  return unitsOf(state, chatId, now);
}

/** Every chat with live units, in a stable order (oldest work first). */
export function allBackground(now: number = Date.now()): Array<{ chatId: string; units: BackgroundUnit[] }> {
  const out: Array<{ chatId: string; units: BackgroundUnit[] }> = [];
  for (const [chatId, s] of state) if (s.expiresAt > now && s.units.length) out.push({ chatId, units: s.units });
  out.sort((a, b) => (a.units[0]?.started_at || 0) - (b.units[0]?.started_at || 0) || a.chatId.localeCompare(b.chatId));
  return out;
}

export function subscribeBackground(fn: (chatIds: ReadonlySet<string>) => void): () => void {
  subscribers.add(fn);
  return () => { subscribers.delete(fn); };
}

/** Stop all background work in one chat (the upstream's chat-wide stop).
 *  Resolves with the upstream's answer; never throws. */
export async function stopBackground(chatId: string): Promise<{ ok: boolean; status: number; error?: string }> {
  try {
    const r = await fetch(apiUrl('/api/parley/background/stop'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId }),
    });
    const body = await r.json().catch(() => ({}));
    return { ok: r.ok && body?.ok !== false, status: r.status, ...(body?.error ? { error: String(body.error) } : {}) };
  } catch (e: any) {
    return { ok: false, status: 0, error: e?.message || 'network' };
  }
}

/** Test-only. */
export function resetBackgroundForTests(): void {
  state = new Map();
  subscribers.clear();
  if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
}
