/**
 * @fileoverview When a live call sounds its hand-over cues
 * (audio/shared/feedback.ts CALL_CUES, docs/LIVE_VOICE.md §Call cues). Pure: the
 * call's event handler (liveVoice.ts) feeds it the bridge's events and plays
 * what it returns; the unit test pins the rule.
 *
 *   handover — `live-delegation` `started`: the question has gone to the
 *              agent (the moment the "Asked the agent" row appears). One per
 *              hand-over; NOT for every supervisor decision, which the
 *              client never sees.
 *   answer   — `live-delegation` `answering`: the bridge saw the server
 *              admit that hand-over's result into a reply, before the reply's
 *              audio. Played before EVERY spoken hand-over result: whether
 *              the voice had already answered the question is not something
 *              the call can tell reliably, so this is a consistent "answer
 *              arriving" cue. At most one per hand-over asked.
 *
 *   ready    — the call's first `listening` (the bridge's "the call is
 *              listening"): once per call, never again on a reconnect. It
 *              replaces the spoken greeting the bridge used to open calls
 *              with, and in live calls it replaces the `listening` WAV
 *              chime (a separate element, outside the call's output).
 *
 * Never in a meeting (the room would hear it).
 */

import type { CallCue } from '../shared/feedback.ts';
import { voiceType } from './voiceProtocol.ts';

/** `asked`/`answered`: hand-overs that may still sound an answer cue, and
 *  answer cues played. `open`: hand-overs started and not yet ended
 *  (finished, failed or cancelled) — the call is "asking" while any is out:
 *  a steer restart's new hand-over starts before the old one's `cancelled`. */
export interface HandoverCueState { asked: number; answered: number; open: number; ready?: boolean }

export function newHandoverCueState(): HandoverCueState {
  return { asked: 0, answered: 0, open: 0, ready: false };
}

/** The ready tone: the first `listening` of a call, once. */
export function readyCue(ev: { type: string }, state: HandoverCueState, meeting: boolean): CallCue | null {
  if (ev.type !== voiceType.listening || meeting || state.ready) return null;
  state.ready = true;
  return 'ready';
}

export function delegationsOpen(state: HandoverCueState): number {
  return state.open;
}

export function handoverCue(ev: { type: string; state?: unknown }, state: HandoverCueState,
  meeting: boolean): CallCue | null {
  if (ev.type !== voiceType.delegation) return null;
  if (ev.state === 'started') state.open++;
  else if (ev.state !== 'answering') {
    // Any other state ends one (finished, failed, cancelled; an unknown one too, as before).
    state.open = Math.max(0, state.open - 1);
    // A hand-over that ended without an answer owes no answer cue.
    if (ev.state === 'failed' || ev.state === 'cancelled') state.asked = Math.max(state.answered, state.asked - 1);
  }
  if (meeting) return null;
  if (ev.state === 'started') { state.asked++; return 'handover'; }
  if (ev.state === 'answering' && state.answered < state.asked) { state.answered++; return 'answer'; }
  return null;
}
