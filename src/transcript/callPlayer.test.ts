import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callPlayerView } from './callPlayer.ts';

test('call player: a finished call plays, says its length and video, never "Meeting transcript"', () => {
  const v = callPlayerView({ status: 'complete', duration_ms: 65_000, frame_count: 14, title: 'Live call 2026-12-20 21:17' }, 'x');
  assert.deepEqual(v, { title: 'Live call 2026-12-20 21:17', subtitle: 'Live call · 1:05 · with video', playable: true, video: true });
  assert.equal(callPlayerView({ status: 'complete', duration_ms: 5_000 }, 'Card').subtitle, 'Live call · 0:05');
  assert.equal(callPlayerView({ status: 'complete', duration_ms: 5_000 }, 'Card').title, 'Card');
});

test('call player: a running call has no audio yet; an unknown one nothing to play', () => {
  assert.equal(callPlayerView({ status: 'recording' }, 't').playable, false);
  assert.equal(callPlayerView({ status: 'recording' }, 't').subtitle, 'Live call · recording…');
  assert.equal(callPlayerView(null, 't').playable, false);
  assert.equal(callPlayerView({ status: 'discarded', duration_ms: 1 }, 't').playable, false);
});

test('text-only call subtitle and player have no media', () => {
  assert.deepEqual(callPlayerView({ status: 'complete', duration_ms: 65000, text_only: true }, 'Call'), {
    title: 'Call', subtitle: 'Live call · 1:05 · text only', playable: false, video: false,
  });
});
