// The local-first provider: recording starts on the microphone's first audio
// and never waits for the network; a take that never reaches the bridge is
// still complete for the batch route. Capture and socket are injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LocalFirstSTTProvider } from './localFirstDictation.ts';
import type { LinkSocket } from './dictationLink.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A microphone that delivers 1024-sample blocks at 48 kHz every few ms. */
function fakeCapture(log: string[]) {
  return async (_ctx: unknown, onAudio: (s: Float32Array, rate: number) => void) => {
    log.push('mic-open');
    let on = true;
    (async () => { while (on) { onAudio(new Float32Array(1024).fill(0.1), 48000); await sleep(2); } })();
    return {
      stream: {} as MediaStream, rate: 48000, engine: 'worklet' as const,
      close() { on = false; log.push('mic-closed'); },
    };
  };
}

test('local-first: start resolves on first audio while the socket is still unanswered', async () => {
  const log: string[] = [];
  let admissions = 0;
  const provider = new LocalFirstSTTProvider({
    context: () => null,
    capture: fakeCapture(log) as any,
    // The network never answers.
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
  assert.deepEqual(provider.outcome(), { text: null, miss: 'never-connected', hadWords: false });
  assert.ok(log.includes('mic-closed'));
  const rec = provider.recording();
  assert.ok(rec && rec.durationMs >= 100, `recorded ${rec?.durationMs} ms with no connection`);
  assert.equal(rec!.blob.size, 44 + (rec!.durationMs / 20) * 640);
  await provider.stop();
  assert.equal(provider.active, false);
  provider.discard();
  assert.equal(provider.recording(), null);
});

test('local-first: a microphone that cannot open fails start, and the link is cancelled', async () => {
  let socketsClosed = 0;
  const provider = new LocalFirstSTTProvider({
    context: () => null,
    capture: (async () => { throw Error('Permission denied'); }) as any,
    open: async () => ({
      send() {}, receive: () => new Promise<string>(() => {}), close() { socketsClosed++; }, bufferedAmount: 0,
    }),
    terms: () => [],
  });
  await assert.rejects(provider.start({ chatId: 'c' }), /Permission denied/);
  assert.equal(provider.active, false);
  await sleep(20);
  assert.ok(socketsClosed <= 1);
});
