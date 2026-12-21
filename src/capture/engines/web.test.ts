import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { SEGMENT_MS } from '../engine.ts';

test('five-second rotation isolates files and stop waits for both recorders during overlap', async t => {
  t.mock.module('../../audio/shared/capture.ts', { namedExports: {
    acquire: async () => ({ getAudioTracks: () => [] }), release() {},
  } });
  t.mock.module('../../audio/shared/session.ts', { namedExports: {} });
  const { createWebEngine } = await import('./web.ts');
  const records: any[] = [];
  let rotate!: () => void;
  let retire!: () => void;
  const timers = {
    setTimeout(fn: () => void, ms: number) { if (ms === 5000) rotate = fn; if (ms === 250) retire = fn; return 1; },
    clearTimeout() {}, setInterval() {}, clearInterval() {},
  };
  class Recorder {
    static isTypeSupported() { return true; }
    state = 'inactive';
    start() { this.state = 'recording'; records.push(this); }
    stop() { this.state = 'inactive'; }
  }
  Object.assign(globalThis, { window: timers, MediaRecorder: Recorder });
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(Date, 'now', () => now);
  const saved: any[] = [];
  const engine = createWebEngine({
    async persist(seg) { saved.push(seg); }, async persistPartial() {}, async remove() {},
    kick() {}, pendingUploads: () => 0, async drained() {}, onUploaded() {},
  });
  await engine.start({ captureId: 'test', startedAt: now, segmentMs: SEGMENT_MS,
    handlers: { onState() {}, onSegmentSealed() {}, onSegmentUploaded() {} } });
  const finish = (n: number) => {
    records[n].ondataavailable({ data: new Blob(['header' + n]) });
    records[n].ondataavailable({ data: new Blob(['tail' + n]) });
    records[n].onstop();
  };
  records[0].onstart();
  now += 5000;
  rotate();
  now += 50;
  records[1].onstart();
  assert.equal(records[0].state, 'recording');
  retire();
  assert.equal(records[0].state, 'inactive');
  finish(0);
  now += 5000;
  rotate();
  records[2].onstart();
  let done = false;
  const stopped = engine.stop().then(() => { done = true; });
  await new Promise(r => setImmediate(r));
  assert.equal(done, false);
  assert.ok(records.every(r => r.state === 'inactive'));
  finish(2);
  await new Promise(r => setImmediate(r));
  assert.equal(done, false);
  finish(1);
  await stopped;
  assert.equal(records.length, 3);
  saved.sort((a, b) => a.seq - b.seq);
  assert.deepEqual(saved.map(s => [s.seq, s.t0Ms, s.nextT0Ms]),
    [[0, 0, 5050], [1, 5050, 10050], [2, 10050, undefined]]);
  assert.deepEqual(await Promise.all(saved.map(s => s.blob.text())), ['header0tail0', 'header1tail1', 'header2tail2']);
});
