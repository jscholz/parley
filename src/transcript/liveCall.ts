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
