/**
 * @fileoverview Tests for primeFeedback() — the iOS in-gesture chime
 * unlock. iOS gates HTMLAudioElement.play() per-element behind user
 * activation; the call-start 'listening' cue fires async (from the
 * bridge envelope) after the activation window may have closed, so the
 * chime element's first-ever play() is blocked. primeFeedback() plays
 * every cached chime element muted inside the opening gesture to mark
 * them user-activated up front.
 *
 * Strategy: inject fake HTMLAudioElement-shaped stubs via the test hooks
 * (OfflineAudioContext/Audio are unavailable under node:test) and assert
 * primeFeedback() plays each one and is idempotent once the full set is
 * cached.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  primeFeedback,
  playFeedback,
  ALL_CHIMES,
  __setPlayerForTests,
  __resetFeedbackForTests,
} from '../src/audio/shared/feedback.ts';

// Imported, not re-listed. A local copy went stale the moment a cue was
// added (link-degraded / link-restored), and the failure it produced —
// primeFeedback never latching `primed` — looked like a regression in
// the prime logic rather than in the list. The catalogue has one
// definition now; see feedback.ts ALL_CHIMES.

function fakeEl() {
  const calls = { play: 0 };
  const el = {
    muted: false,
    currentTime: 0,
    play() { calls.play++; return Promise.resolve(); },
    pause() { /* noop */ },
  };
  return { el: el as unknown as HTMLAudioElement, calls };
}

describe('primeFeedback', () => {
  beforeEach(() => __resetFeedbackForTests());

  it('plays every cached chime element once', () => {
    const fakes = ALL_CHIMES.map((name) => {
      const f = fakeEl();
      __setPlayerForTests(name, f.el);
      return f;
    });
    primeFeedback();
    for (const f of fakes) {
      assert.equal(f.calls.play, 1, 'each cached chime element should be played once');
    }
  });

  it('is idempotent once the full set is unlocked', () => {
    const fakes = ALL_CHIMES.map((name) => {
      const f = fakeEl();
      __setPlayerForTests(name, f.el);
      return f;
    });
    primeFeedback();
    primeFeedback();
    primeFeedback();
    for (const f of fakes) {
      assert.equal(f.calls.play, 1, 'play() must not re-fire after the set is primed');
    }
  });

  it('does not latch primed when the set is incomplete, then primes once complete', () => {
    // Only a partial set cached — primeFeedback must NOT mark itself done,
    // so a later gesture (after the rest render) still unlocks them.
    const first = fakeEl();
    __setPlayerForTests('listening', first.el);
    primeFeedback();
    assert.equal(first.calls.play, 1);

    // Remaining chimes arrive; the next gesture unlocks the full set.
    const rest = ALL_CHIMES.filter((n) => n !== 'listening').map((name) => {
      const f = fakeEl();
      __setPlayerForTests(name, f.el);
      return f;
    });
    primeFeedback();
    for (const f of rest) {
      assert.equal(f.calls.play, 1, 'newly-cached chimes unlock on the next gesture');
    }
  });
});

// 2026-12-25: local-first dictation chimes ~30 ms after the tap — inside the
// prime's 60 ms muted unlock. The chime must play audibly and not be paused
// by the unlock's timer.
describe('primeFeedback then an immediate chime', () => {
  beforeEach(() => __resetFeedbackForTests());
  it('the chime is unmuted and the unlock timer does not pause it', async () => {
    const log: string[] = [];
    for (const name of ALL_CHIMES) {
      const el = {
        muted: false, currentTime: 0, volume: 1,
        play() { log.push(`${name}:play:${this.muted ? 'muted' : 'audible'}`); return Promise.resolve(); },
        pause() { log.push(`${name}:pause`); },
      };
      __setPlayerForTests(name, el as unknown as HTMLAudioElement);
    }
    primeFeedback();
    log.length = 0;
    playFeedback('listening');
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(log.filter((l) => l.startsWith('listening:')), ['listening:play:audible']);
  });
});
