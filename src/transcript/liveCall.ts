/**
 * @fileoverview Words for a live voice call in the transcript
 * (docs/LIVE_VOICE.md §Recording): the call's card subtitle and the label
 * on each line said during it. Pure — the reconciler draws with these and
 * the unit test pins them.
 */

/** m:ss, or h:mm:ss — a call's length on its card. */
export function fmtCallDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** The line under a live call card's title: recording, or how long the
 *  call was and "with video" when the camera was recorded (owner, box
 *  round 1: "Live call · m:ss", never "Meeting transcript"). */
export function callCardSubtitle(spec: { live?: boolean; durationMs?: number; video?: boolean }): string {
  if (spec.live) return 'Live call · recording…';
  const parts = ['Live call'];
  if (typeof spec.durationMs === 'number' && spec.durationMs > 0) parts.push(fmtCallDuration(spec.durationMs));
  if (spec.video === true) parts.push('with video');
  return parts.join(' · ');
}

/** Who said a line of a live call, as its row labels it. */
export function liveLineLabel(role: 'user' | 'assistant', agent: string): string {
  return role === 'user' ? 'You · live call' : `${agent} · live call`;
}

/** The origin of a turn a live call put to the agent (audio-bridge
 *  agent_turn.py, `ask_agent`): its text is the call's digest, then the
 *  request (live_voice.py with_digest). Shown as one compact line. */
export const LIVE_ASK_ORIGIN = 'live_ask';
const LIVE_ASK_REQUEST = '[Request from the live call]';

/** A hand-over's request and the call context the agent got with it.
 *  Pure; a text without the digest is all request. */
export function liveAskView(text: string): { request: string; context: string[] } {
  const t = String(text || '').replace(/^\s*\[voice\]\s*/, '');
  const i = t.indexOf(LIVE_ASK_REQUEST);
  if (i < 0) return { request: t.trim(), context: [] };
  const context = t.slice(0, i).split('\n').map((l) => l.trim()).filter((l) => l && !/^\[Live call\b/.test(l));
  return { request: t.slice(i + LIVE_ASK_REQUEST.length).trim(), context };
}

/** The line the chat shows for a hand-over (owner, box round 1). */
export function liveAskSummary(request: string, agent: string): string {
  return `Asked ${agent || 'your agent'} during the call: ${request}`;
}
