// Pure decisions for the persistent stream channel (proxyClient.ts owns the
// EventSource; this owns the rules, so they can be tested without one).
//
// Two field facts drive them (production hang, 2027-01-01):
//
//  1. An EventSource whose (re)connect is ANSWERED with a non-200 — a
//     reverse proxy / port-forward returning 502/503 while the server
//     process comes up — fails HARD (readyState CLOSED) and the browser
//     never retries it. Only a connection-level failure keeps the native
//     retry loop. So the client must own a reopen policy for CLOSED.
//  2. Stream ids are process-local. A cursor from a previous server life
//     is meaningless to the new process, so the server advertises a boot
//     id (`hello` frame) and the client compares it with the last one.

/** Delay before reopening a hard-closed channel, by consecutive failed
 *  attempt (1-based): 1s, 2s, 4s, 8s, 15s, then every 30s for as long as
 *  the page lives — the server may be down for minutes, and giving up
 *  is exactly the bug. */
export const REOPEN_LADDER_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

export function reopenDelayMs(attempt: number): number {
  const i = Math.max(1, Math.floor(attempt)) - 1;
  return REOPEN_LADDER_MS[Math.min(i, REOPEN_LADDER_MS.length - 1)];
}

/** What a `hello` frame means for the client's cursor.
 *   - first contact: remember the boot id, nothing is owed;
 *   - same boot id: same timeline, cursor stays valid;
 *   - different boot id: the server restarted — drop the cursor (its ids
 *     belong to another life) and owe a transcript reconcile, because the
 *     new ring cannot replay what happened while we were away. */
export function onBootId(prev: string | null, next: string | null): {
  bootId: string | null;
  dropCursor: boolean;
  reconcile: boolean;
} {
  if (!next) return { bootId: prev, dropCursor: false, reconcile: false };
  if (prev === null || prev === next) return { bootId: next, dropCursor: false, reconcile: false };
  return { bootId: next, dropCursor: true, reconcile: true };
}
