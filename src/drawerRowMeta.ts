/**
 * @fileoverview The drawer row's meta line, in the iPhone's words
 * (spec B3, 2026-12-16): "2h · 230 turns · 3.9k tool calls".
 *
 * Mirrors ChatSection.shortAge / workSummary in the native app
 * (mobile/ios/ParleyNative/Core/Models.swift) so the two lists read the
 * same. Pure: the caller passes `now`, so the cuts are testable.
 */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "now", "12m", "3h" (same day), then the weekday inside a week, then
 *  "8 Dec": short enough to sit beside a title. Empty for no time. */
export function shortAge(epochSec: number | null | undefined, nowMs: number = Date.now()): string {
  if (!epochSec) return '';
  const thenMs = epochSec * 1000;
  const seconds = (nowMs - thenMs) / 1000;
  if (seconds < 60) return 'now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  const then = new Date(thenMs);
  const now = new Date(nowMs);
  const sameDay = then.getFullYear() === now.getFullYear() && then.getMonth() === now.getMonth() && then.getDate() === now.getDate();
  if (sameDay) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 7 * 86400) return WEEKDAYS[then.getDay()];
  return `${then.getDate()} ${MONTHS[then.getMonth()]}`;
}

/** 1234 → "1.2k"; under a thousand, the number itself. */
export function shortCount(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

/** "119 turns · 1.5k tool calls": how much work a chat holds. Zero parts
 *  are left out, as on the iPhone. When the backend sends no turn/tool
 *  split (older plugins), the message count stands in. */
export function workSummary(s: { turnCount?: number; toolCount?: number; messageCount?: number }): string {
  const turns = s.turnCount;
  const tools = s.toolCount;
  if (typeof turns === 'number' || typeof tools === 'number') {
    const parts: string[] = [];
    if (turns && turns > 0) parts.push(`${shortCount(turns)} ${turns === 1 ? 'turn' : 'turns'}`);
    if (tools && tools > 0) parts.push(`${shortCount(tools)} ${tools === 1 ? 'tool call' : 'tool calls'}`);
    return parts.join(' · ');
  }
  const n = s.messageCount || 0;
  return `${shortCount(n)} ${n === 1 ? 'message' : 'messages'}`;
}
