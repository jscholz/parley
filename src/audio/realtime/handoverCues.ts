/**
 * @fileoverview When a live call sounds its hand-over cues
 * (audio/shared/feedback.ts CALL_CUES, docs/LIVE_VOICE.md §Cues). Pure: the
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
 * Never in a meeting (the room would hear it).
 */

import type { CallCue } from '../shared/feedback.ts';
import { voiceType } from './voiceProtocol.ts';

export interface HandoverCueState { asked: number; answered: number }

export function newHandoverCueState(): HandoverCueState {
  return { asked: 0, answered: 0 };
}

export function handoverCue(ev: { type: string; state?: unknown }, state: HandoverCueState,
  meeting: boolean): CallCue | null {
  if (meeting || ev.type !== voiceType.delegation) return null;
  if (ev.state === 'started') { state.asked++; return 'handover'; }
  if (ev.state === 'answering' && state.answered < state.asked) { state.answered++; return 'answer'; }
  return null;
}
