// Live dictation's capture against a fake Web Audio graph and the REAL shared
// capture owner (capture.ts): the worklet is inlined (no network), a stalled
// worklet falls back to a ScriptProcessor at once, close() frees the capture
// slot (the meeting recorder's guard sees it free), and a suspended context
// is resumed.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const track = { stop() { track.stopped++; }, stopped: 0, readyState: 'live', label: 'fake', getSettings: () => ({}) };
Object.assign(navigator, {
  mediaDevices: {
    async getUserMedia() { return { getAudioTracks: () => [track], getTracks: () => [track] }; },
    async enumerateDevices() { return []; },
  },
});

const capture = await import('./capture.ts');
const { openDictationCapture, WORKLET_SOURCE, WORKLET_WAIT_MS } = await import('./dictationCapture.ts');

class Node { connected: unknown[] = []; disconnected = false; connect(n: unknown) { this.connected.push(n); return n; } disconnect() { this.disconnected = true; } }
class FakeCtx {
  state = 'running';
  sampleRate = 48000;
  destination = new Node();
  closed = false;
  resumes = 0;
  modules: string[] = [];
  onstatechange: (() => void) | null = null;
  addModuleMs: number;
  constructor(addModuleMs = 0) { this.addModuleMs = addModuleMs; }
  audioWorklet = { addModule: (url: string) => { this.modules.push(url); return Number.isFinite(this.addModuleMs) ? new Promise((r) => setTimeout(r, this.addModuleMs)) : new Promise(() => {}); } };
  createMediaStreamSource() { return new Node(); }
  createGain() { return Object.assign(new Node(), { gain: { value: 1 } }); }
  createAnalyser() { return Object.assign(new Node(), { fftSize: 0 }); }
  createScriptProcessor() { return Object.assign(new Node(), { onaudioprocess: null as unknown }); }
  resume() { this.resumes++; this.state = 'running'; return Promise.resolve(); }
  close() { this.closed = true; this.state = 'closed'; return Promise.resolve(); }
}
class FakeWorkletNode extends Node { port = { onmessage: null as unknown, postMessage() {} }; }
Object.assign(globalThis, { AudioWorkletNode: FakeWorkletNode });

test('capture: the worklet comes from a Blob URL (no request to the server), on its own context', async () => {
  const ctx = new FakeCtx();
  const c = await openDictationCapture(ctx as never, () => {});
  try {
    assert.equal(c.engine, 'worklet');
    assert.match(ctx.modules[0], /^blob:/);
    assert.match(WORKLET_SOURCE, /registerProcessor\('dictation-pcm'/);
    assert.ok(c.analyser, 'the waveform analyser lives on the capture context');
    assert.equal(capture.currentOwner(), 'dictation');
  } finally { c.close(); }
  assert.equal(capture.currentOwner(), null);
  assert.equal(capture.meetingBlocks(true), null, 'the meeting recorder may start');
  assert.ok(ctx.closed);
});

test('capture: a worklet that is not running in time → ScriptProcessor, without waiting longer', async () => {
  const ctx = new FakeCtx(Infinity);
  const t0 = Date.now();
  const c = await openDictationCapture(ctx as never, () => {});
  try {
    assert.equal(c.engine, 'script-processor');
    assert.ok(Date.now() - t0 < WORKLET_WAIT_MS + 200, `took ${Date.now() - t0} ms`);
  } finally { c.close(); }
  assert.equal(capture.currentOwner(), null);
});

test('capture: a suspended or interrupted context is resumed while recording', async () => {
  const ctx = new FakeCtx();
  const c = await openDictationCapture(ctx as never, () => {});
  try {
    const before = ctx.resumes;
    ctx.state = 'interrupted';
    ctx.onstatechange?.();
    assert.equal(ctx.resumes, before + 1);
  } finally { c.close(); }
  assert.equal(ctx.onstatechange, null);
});

test('capture: no Web Audio → no microphone held', async () => {
  await assert.rejects(openDictationCapture(null, () => {}), /Web Audio unavailable/);
  assert.equal(capture.currentOwner(), null);
});
