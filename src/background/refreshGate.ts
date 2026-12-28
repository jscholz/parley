/**
 * @fileoverview When a stream (re)open should re-read the drawer list
 * (it carries state that is never replayed: background work, which chats
 * have a turn). Only a visible tab, only a RE-open (boot refreshes on its
 * own), and coalesced: never while one is in flight or right after one.
 */
export const STREAM_OPEN_REFRESH_COOLDOWN_MS = 2_000;

export function shouldRefreshOnStreamOpen(s: {
  visible: boolean; firstOpen: boolean; inFlight: boolean; lastDoneAt: number; now: number;
}): boolean {
  if (!s.visible || s.firstOpen || s.inFlight) return false;
  return s.now - s.lastDoneAt >= STREAM_OPEN_REFRESH_COOLDOWN_MS;
}
