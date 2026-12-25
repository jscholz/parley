// The local-first provider: recording starts on the microphone's first audio
// and never waits for the network; every way out of a start releases the
// microphone; a take that never reaches the bridge is still complete for the
// batch route. Capture and socket are injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalFirstSTTProvider } from './localFirstDictation.ts';
import type { LinkSocket } from './dictationLink.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Mic = { opens: number; closes: number; flushes: number; live: number };

/** A microphone that opens after `openMs` and delivers 1024-sample blocks at
 *  48 kHz every few ms from `firstAudioMs` on (Infinity: never). */
function fakeCapture(mic: Mic, { openMs = 0, firstAudioMs = 0, fail = false } = {}) {
  return async (_ctx: unknown, onAudio: (s: Float32Array, rate: number) => void, signal?: AbortSignal) => {
    mic.opens++;
    await sleep(openMs);
    if (fail) throw Error('Permission denied');
    mic.live++;
    let on = true;
    if (Number.isFinite(firstAudioMs)) {
      (async () => { await sleep(firstAudioMs); while (on) { onAudio(new Float32Array(1024).fill(0.1), 48000); await sleep(2); } })();
    }
    void signal;
    return {
      stream: {} as MediaStream, rate: 48000, engine: 'worklet' as const, analyser: null,
      async flush() { mic.flushes++; },
      close() { if (on) { on = false; mic.live--; mic.closes++; } },
    };
  };
}
const neverSocket = (counter: { opened: number; closed: number }) => () => {
  counter.opened++;
  return Promise.resolve<LinkSocket>({
    send() {}, receive: () => new Promise<string>(() => {}), close() { counter.closed++; }, bufferedAmount: 0,
  });
};
const mic0 = (): Mic => ({ opens: 0, closes: 0, flushes: 0, live: 0 });

test('local-first: start resolves on first audio while the socket is still unanswered', async () => {
  const mic = mic0();
  let admissions = 0;
  const provider = new LocalFirstSTTProvider({
    context: () => null,
    capture: fakeCapture(mic) as any,
    open: () => { admissions++; return new Promise<LinkSocket>(() => {}); },
    terms: () => [],
  });
  const t0 = Date.now();
  await provider.start({ chatId: 'c' });
  assert.ok(Date.now() - t0 < 500, 'start did not wait for the network');
  assert.equal(provider.active, true);
  assert.equal(admissions, 1, 'the link starts in parallel');
  assert.equal(provider.linkState(), 'connecting');
  await sleep(120);
  assert.equal(provider.needsFinish(), true);
  const text = await provider.finish(1000);
  assert.equal(text, null);
  const o = provider.outcome()!;
  assert.equal(o.miss, 'never-connected');
  assert.equal(o.hadWords, false);
  assert.equal(mic.flushes, 1, 'the worklet tail is flushed into the take');
  assert.equal(mic.live, 0);
  const rec = provider.recording();
  assert.ok(rec && rec.durationMs >= 100, `recorded ${rec?.durationMs} ms with no connection`);
  assert.equal(rec!.blob.size, 44 + (rec!.durationMs / 20) * 640);
  const tail = provider.recording(6)!;
  assert.equal(tail.durationMs, rec!.durationMs - 100);
  await provider.stop();
  assert.equal(provider.active, false);
  assert.ok(provider.recording(), 'a take the socket could not finish is kept for the batch route');
  provider.discard();
  assert.equal(provider.recording(), null);
});

test('local-first: stop without a failed finish drops the take (no 30 MB pinned on the singleton)', async () => {
  const mic = mic0();
  const provider = new LocalFirstSTTProvider({ context: () => null, capture: fakeCapture(mic) as any, open: neverSocket({ opened: 0, closed: 0 }), terms: () => [] });
  await provider.start({ chatId: 'c' });
  await sleep(50);
  await provider.stop();
  assert.equal(provider.recording(), null);
  assert.equal(mic.live, 0);
});

test('local-first: a microphone that cannot open fails start, and the link is cancelled', async () => {
  const sockets = { opened: 0, closed: 0 };
  const mic = mic0();
  const provider = new LocalFirstSTTProvider({
    context: () => null, capture: fakeCapture(mic, { openMs: 30, fail: true }) as any, open: neverSocket(sockets), terms: () => [],
  });
  await assert.rejects(provider.start({ chatId: 'c' }), /Permission denied/);
  assert.equal(provider.active, false);
  assert.equal(sockets.opened, 1);
  assert.equal(sockets.closed, 1, 'the socket the link had opened is closed');
});

// Finding 1 (2026-12-25): ✕ in each window of a start releases the microphone.
for (const [label, opts, abortAfterMs] of [
  ['while the microphone prompt is open', { openMs: 10_000 }, 20],
  ['after the microphone opened, before its first audio', { openMs: 0, firstAudioMs: Infinity }, 30],
] as const) {
  test(`local-first: abortStart ${label} releases the microphone at once`, async () => {
    const mic = mic0();
    const sockets = { opened: 0, closed: 0 };
    const provider = new LocalFirstSTTProvider({ context: () => null, capture: fakeCapture(mic, opts) as any, open: neverSocket(sockets), terms: () => [] });
    const started = provider.start({ chatId: 'c' });
    await sleep(abortAfterMs);
    const t0 = Date.now();
    provider.abortStart();
    await assert.rejects(started, (e: any) => e?.name === 'AbortError');
    assert.ok(Date.now() - t0 < 50, `start gave up after ${Date.now() - t0} ms`);
    assert.equal(mic.live, 0, 'no microphone left open');
    assert.equal(provider.active, false);
    assert.equal(sockets.closed, sockets.opened, 'no link left running');
    // A new take can start straight away.
    const again = new LocalFirstSTTProvider({ context: () => null, capture: fakeCapture(mic) as any, open: neverSocket(sockets), terms: () => [] });
    await again.start({ chatId: 'c' });
    await again.stop();
    assert.equal(mic.live, 0);
  });
}

test('local-first: a second start while one is opening joins it (one microphone, one link)', async () => {
  const mic = mic0();
  const sockets = { opened: 0, closed: 0 };
  const provider = new LocalFirstSTTProvider({ context: () => null, capture: fakeCapture(mic, { openMs: 40 }) as any, open: neverSocket(sockets), terms: () => [] });
  const a = provider.start({ chatId: 'c' });
  const b = provider.start({ chatId: 'c' });
  assert.equal(a, b);
  await Promise.all([a, b]);
  await sleep(20);
  assert.equal(mic.opens, 1);
  assert.equal(sockets.opened, 1);
  await provider.stop();
  assert.equal(mic.live, 0);
  assert.equal(sockets.closed, 1);
});

/** A socket to a bridge that answers the hello, acknowledges frames, says
 *  what `script` gives it, and answers finish with `final`. */
function scriptedSocket(script: object[], final: object) {
  return () => {
    let started = false;
    const inbox: string[] = [];
    const waiters: Array<(s: string) => void> = [];
    const push = (m: object) => { const s = JSON.stringify(m); const w = waiters.shift(); if (w) w(s); else inbox.push(s); };
    let seq = 0;
    return Promise.resolve<LinkSocket>({
      send(data) {
        if (typeof data !== 'string') {
          seq = new DataView(data).getUint32(0, false);
          if (seq % 10 === 0) push({ type: 'ack', seq });
          return;
        }
        const msg = JSON.parse(data);
        if (!started) { started = true; push({ type: 'ack', seq: 0 }); for (const m of script) push(m); return; }
        if (msg.type === 'finish') { push({ type: 'ack', seq }); push(final); }
      },
      receive: () => { const m = inbox.shift(); return m !== undefined ? Promise.resolve(m) : new Promise<string>((r) => waiters.push(r)); },
      close() {}, bufferedAmount: 0,
    });
  };
}

test('local-first: the take clock is the audio recorded — exact with the link down', async () => {
  const mic = mic0();
  const counter = { opened: 0, closed: 0 };
  const provider = new LocalFirstSTTProvider({
    context: () => null, capture: fakeCapture(mic) as any, open: neverSocket(counter), terms: () => [],
  });
  assert.equal(provider.takeTime(), 0);
  await provider.start({ chatId: 'c' });
  await sleep(60);
  // Never connected, nothing acknowledged: the stamp is still the audio recorded.
  const t = provider.takeTime();
  const recorded = provider.recording()!.durationMs / 1000;
  assert.ok(t > 0 && provider.linkState() !== 'live');
  assert.ok(recorded >= t && recorded - t < 0.1, `${t} vs ${recorded}`);
  await provider.stop();
});

test('local-first: word times pass through from the socket (live words and the complete-take final)', async () => {
  const mic = mic0();
  const provider = new LocalFirstSTTProvider({
    context: () => null, capture: fakeCapture(mic) as any, terms: () => [],
    open: scriptedSocket([
      { type: 'transcript', role: 'user', text: 'hi', is_final: true, words: [['hi', 0.1, 0.3]] },
      { type: 'transcript', role: 'user', text: 'there', is_final: false },
    ], { type: 'dictation-final', id: 't', text: 'Hi there.', words: [['Hi', 0.1, 0.3], ['there.', 0.4, 0.8]] }),
  });
  const events: unknown[] = [];
  provider.onTranscript((ev) => events.push(ev));
  await provider.start({ chatId: 'c' });
  for (let i = 0; i < 100 && events.length < 2; i++) await sleep(10);
  assert.deepEqual(events, [
    { type: 'transcript', text: 'hi', is_final: true, role: 'user', words: [['hi', 0.1, 0.3]] },
    { type: 'transcript', text: 'there', is_final: false, role: 'user' },
  ]);
  assert.deepEqual(await provider.finish(2000), { text: 'Hi there.', words: [['Hi', 0.1, 0.3], ['there.', 0.4, 0.8]] });
  assert.deepEqual(provider.outcome()?.words, [['Hi', 0.1, 0.3], ['there.', 0.4, 0.8]]);
  await provider.stop();
});
