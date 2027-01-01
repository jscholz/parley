/**
 * @fileoverview The live call's hand-over cues: which bridge event sounds
 * which cue (handoverCues.ts), and what the cues are (feedback.ts): short,
 * quiet, faded at both ends, scheduled on the call's own output.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { delegationsOpen, handoverCue, newHandoverCueState, readyCue } from './handoverCues.ts';
import { CALL_CUE_PEAK, callCueNotes, callCuePeak, playCallCue, scheduleCallCue } from '../shared/feedback.ts';

const delegation = (state: string) => ({ type: 'live-delegation', state });

describe('hand-over cue rule', () => {
  it('a hand-over starting sounds the hand-over cue; its answer arriving sounds the answer cue, once', () => {
    const state = newHandoverCueState();
    const heard = ['started', 'finished', 'answering', 'answering', 'failed'].map(s => handoverCue(delegation(s), state, false));
    assert.deepEqual(heard, ['handover', null, 'answer', null, null]);
  });

  it('one answer cue per hand-over asked, whatever order the answers come in', () => {
    const state = newHandoverCueState();
    const heard = ['started', 'started', 'finished', 'answering', 'finished', 'answering', 'answering']
      .map(s => handoverCue(delegation(s), state, false));
    assert.deepEqual(heard, ['handover', 'handover', null, 'answer', null, 'answer', null]);
  });

  it('a withdrawn or failed hand-over owes no answer cue (a steer restart: old cancelled after the new one started)', () => {
    const state = newHandoverCueState();
    const heard = ['started', 'started', 'cancelled', 'finished', 'answering', 'answering']
      .map(s => handoverCue(delegation(s), state, false));
    assert.deepEqual(heard, ['handover', 'handover', null, null, 'answer', null]);
    const failed = newHandoverCueState();
    assert.deepEqual(['started', 'failed', 'answering'].map(s => handoverCue(delegation(s), failed, false)), ['handover', null, null]);
  });

  it('the call is still asking while any hand-over is out', () => {
    const state = newHandoverCueState();
    const open = ['started', 'started', 'cancelled', 'answering', 'finished', 'failed']
      .map(s => { handoverCue(delegation(s), state, false); return delegationsOpen(state); });
    assert.deepEqual(open, [1, 2, 1, 1, 0, 0]);
    // Meetings count too (their status line), without cues.
    const meeting = newHandoverCueState();
    assert.equal(handoverCue(delegation('started'), meeting, true), null);
    assert.equal(delegationsOpen(meeting), 1);
  });

  it('an answer with no hand-over asked on this call is no cue (a fresh call after a reconnect)', () => {
    assert.equal(handoverCue(delegation('answering'), newHandoverCueState(), false), null);
  });

  it('nothing in a meeting, and nothing for other events', () => {
    const state = newHandoverCueState();
    assert.equal(handoverCue(delegation('started'), state, true), null);
    assert.equal(handoverCue(delegation('answering'), state, true), null);
    assert.equal(handoverCue({ type: 'live-reply', state: 'started' }, state, false), null);
    assert.equal(handoverCue({ type: 'live-delegation' }, state, false), null);
  });
});

describe('ready tone rule', () => {
  const listening = { type: 'listening' };
  it("a call's first listening sounds the ready tone, once; a reconnect's listening does not", () => {
    const state = newHandoverCueState();
    const heard = [listening, { type: 'live-state', state: 'reconnecting' }, { type: 'live-state', state: 'ready' }, listening, listening]
      .map(ev => readyCue(ev, state, false));
    assert.deepEqual(heard, ['ready', null, null, null, null]);
    // A new call starts over.
    assert.equal(readyCue(listening, newHandoverCueState(), false), 'ready');
  });

  it('never in a meeting, never for other events', () => {
    const state = newHandoverCueState();
    assert.equal(readyCue(listening, state, true), null);
    assert.equal(readyCue({ type: 'live-delegation' }, state, false), null);
    assert.equal(readyCue(listening, state, false), 'ready', 'a meeting listening did not use up the call tone');
  });

  it("the ready tone is the listening chime's two rising notes (440 -> 523 Hz)", () => {
    assert.deepEqual(callCueNotes('ready').map(n => n.hz), [440, 523]);
    const { ctx, oscillators } = fakeContext();
    scheduleCallCue('ready', ctx as unknown as BaseAudioContext, 10, 0.063);
    assert.deepEqual(oscillators.map(o => o.hz), [440, 523]);
  });
});

function fakeContext() {
  const events: { node: number; what: string; value: number; at: number }[] = [];
  const oscillators: { hz: number; start: number; stop: number; type: string }[] = [];
  let nodes = 0;
  const param = (node: number, what: string) => ({
    setValueAtTime(value: number, at: number) { events.push({ node, what: what + ':set', value, at }); },
    linearRampToValueAtTime(value: number, at: number) { events.push({ node, what: what + ':ramp', value, at }); },
  });
  const ctx = {
    state: 'running', currentTime: 10, destination: { id: 'destination' },
    connections: [] as [string, unknown][],
    createOscillator() {
      const id = ++nodes;
      const osc = { type: '', frequency: param(id, 'hz'), start(t: number) { o.start = t; }, stop(t: number) { o.stop = t; },
        connect(to: unknown) { ctx.connections.push(['osc', to]); } };
      const o = { hz: 0, start: 0, stop: 0, get type() { return osc.type; } } as any;
      oscillators.push(o);
      const freq = osc.frequency;
      osc.frequency = { ...freq, setValueAtTime(v: number, at: number) { o.hz = v; freq.setValueAtTime(v, at); } } as any;
      return osc;
    },
    createGain() {
      const id = ++nodes;
      return { gain: param(id, 'gain'), connect(to: unknown) { ctx.connections.push(['gain', to]); } };
    },
  };
  return { ctx, events, oscillators };
}

describe('the cues themselves', () => {
  it('hand-over: one soft low note of 150 ms; answer: two rising notes of 90 ms', () => {
    assert.deepEqual(callCueNotes('handover'), [{ hz: 294, at: 0, length: 0.15 }]);
    const answer = callCueNotes('answer');
    assert.equal(answer.length, 2);
    assert.ok(answer[1].hz > answer[0].hz && answer.every(n => n.length === 0.09));
  });

  it('peaks about −24 dBFS at the default volume, silent at volume 0', () => {
    assert.ok(Math.abs(20 * Math.log10(callCuePeak(0.85)) + 24) < 0.1);
    assert.equal(callCuePeak(0.85), CALL_CUE_PEAK);
    assert.equal(callCuePeak(0), 0);
    assert.ok(callCuePeak(1) < 0.08, 'full volume stays well below speech');
  });

  it('every note fades in from and out to zero inside its length, straight into the output', () => {
    for (const name of ['ready', 'handover', 'answer'] as const) {
      const { ctx, events, oscillators } = fakeContext();
      scheduleCallCue(name, ctx as unknown as BaseAudioContext, 10, 0.063);
      const notes = callCueNotes(name);
      assert.equal(oscillators.length, notes.length);
      notes.forEach((note, i) => {
        assert.equal(oscillators[i].hz, note.hz);
        assert.equal(oscillators[i].start, 10 + note.at);
        const gains = events.filter(e => e.what.startsWith('gain') && e.node === 2 * i + 2);
        assert.equal(gains[0].value, 0, 'starts silent');
        assert.equal(gains[0].at, 10 + note.at);
        assert.equal(Math.max(...gains.map(g => g.value)), 0.063);
        const last = gains[gains.length - 1];
        assert.deepEqual([last.what, last.value], ['gain:ramp', 0], 'ends silent with a ramp, not a step');
        assert.ok(Math.abs(last.at - (10 + note.at + note.length)) < 1e-9);
        assert.ok(oscillators[i].stop > last.at, 'the oscillator outlives its fade');
      });
      assert.ok(ctx.connections.filter(([from]) => from === 'gain').every(([, to]) => to === ctx.destination));
    }
  });

  it('plays nothing without a running call output', () => {
    const suspended = { ...fakeContext().ctx, state: 'suspended' };
    assert.doesNotThrow(() => playCallCue('answer', suspended as unknown as BaseAudioContext));
    assert.doesNotThrow(() => playCallCue('answer', null));
  });
});
