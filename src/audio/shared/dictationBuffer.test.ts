import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DictationBuffer, MAX_FRAMES, LIVE_LIMIT_FRAMES } from './dictationBuffer.ts';
import { PcmFramer, FRAME_BYTES, FRAME_SAMPLES, framesToWav, frameLevel } from './dictationPcm.ts';

const frame = (fill: number) => {
  const f = new Uint8Array(FRAME_BYTES);
  const v = new DataView(f.buffer);
  for (let i = 0; i < FRAME_SAMPLES; i++) v.setInt16(i * 2, fill, true);
  return f;
};
const seqOf = (packet: ArrayBuffer) => new DataView(packet).getUint32(0, false);

test('buffer: absolute sequence numbers, packets carry a big-endian seq then the PCM', () => {
  const b = new DictationBuffer();
  assert.equal(b.last, 0);
  assert.equal(b.resumeFrom, 1);
  assert.equal(b.append(frame(1)), 1);
  assert.equal(b.append(frame(2)), 2);
  assert.equal(b.append(frame(3)), 3);
  assert.equal(b.durationMs, 60);
  const p = b.packet(2)!;
  assert.equal(p.byteLength, 4 + FRAME_BYTES);
  assert.equal(seqOf(p), 2);
  assert.equal(new DataView(p).getInt16(4, true), 2);
  assert.equal(b.packet(0), null);
  assert.equal(b.packet(4), null);
  assert.equal(b.packet(1.5), null);
  assert.throws(() => b.append(new Uint8Array(10)), /frame size/);
});

test('buffer: acks only move forward, never past the last frame; resume follows the ack', () => {
  const b = new DictationBuffer();
  for (let i = 0; i < 25; i++) b.append(frame(i));
  b.acknowledge(10);
  assert.equal(b.resumeFrom, 11);
  assert.equal(b.backlog, 15);
  b.acknowledge(10);   // duplicate
  b.acknowledge(4);    // stale
  assert.equal(b.acknowledged, 10);
  b.acknowledge(99);   // beyond what was written
  assert.equal(b.acknowledged, 25);
  assert.equal(b.backlog, 0);
  // A fresh bridge: replay from the first frame, which is still there.
  assert.equal(b.restart(), true);
  assert.equal(b.resumeFrom, 1);
  assert.equal(seqOf(b.packet(1)!), 1);
});

test('buffer: bounded — stops one second short of the bridge live limit', () => {
  assert.equal(MAX_FRAMES, LIVE_LIMIT_FRAMES - 50);
  const b = new DictationBuffer(3);
  assert.equal(b.append(frame(0)), 1);
  assert.equal(b.append(frame(0)), 2);
  assert.equal(b.append(frame(0)), 3);
  assert.equal(b.full, true);
  assert.equal(b.append(frame(0)), 0);
  assert.equal(b.last, 3);
});

test('buffer: the complete take as a WAV, 8 kHz when 16 kHz would pass the ceiling', async () => {
  const b = new DictationBuffer();
  for (let i = 0; i < 50; i++) b.append(frame(1000));
  const wav = b.wav();
  assert.equal(wav.type, 'audio/wav');
  assert.equal(wav.size, 44 + 50 * FRAME_BYTES);
  const head = new DataView(await wav.arrayBuffer());
  assert.equal(head.getUint32(24, true), 16000);
  const small = framesToWav(Array.from({ length: 50 }, () => frame(1000)), 44 + 50 * FRAME_BYTES - 1);
  const h8 = new DataView(await small.arrayBuffer());
  assert.equal(h8.getUint32(24, true), 8000);
  assert.equal(small.size, 44 + 50 * FRAME_BYTES / 2);
  assert.equal(h8.getInt16(44, true), 1000);
});

test('framer: 48 kHz → 16 kHz, 320-sample PCM16 frames, box-filtered', () => {
  const f = new PcmFramer();
  const out = f.push(new Float32Array(960).fill(0.5), 48000);
  assert.equal(out.length, 1);
  assert.equal(out[0].byteLength, FRAME_BYTES);
  const v = new DataView(out[0].buffer);
  assert.equal(v.getInt16(0, true), 16384);
  assert.equal(v.getInt16(638, true), 16384);
  assert.ok(Math.abs(frameLevel(out[0]) - 0.5) < 1e-3);
  // Clipped, not wrapped.
  const loud = f.push(new Float32Array(960).fill(2), 48000)[0];
  assert.equal(new DataView(loud.buffer).getInt16(0, true), 32767);
});

test('framer: fractional rates frame the right amount of audio; flush pads the tail', () => {
  const f = new PcmFramer();
  let frames = 0;
  // One second of 44.1 kHz in uneven blocks.
  for (const n of [128, 1000, 441, 20000, 22531]) frames += f.push(new Float32Array(n).fill(0.25), 44100).length;
  assert.equal(frames, 50);
  f.flush();
  assert.equal(f.flush(), null);
  // A partial frame is padded with silence.
  const h = new PcmFramer();
  assert.equal(h.push(new Float32Array(480).fill(0.25), 48000).length, 0);
  const tail = h.flush()!;
  assert.equal(tail.byteLength, FRAME_BYTES);
  const tv = new DataView(tail.buffer);
  assert.equal(tv.getInt16(0, true), 8192);
  assert.equal(tv.getInt16(158 * 2, true), 8192);
  assert.equal(tv.getInt16(161 * 2, true), 0);
  // 16 kHz passes straight through.
  const g = new PcmFramer();
  const same = g.push(new Float32Array(320).fill(-0.5), 16000);
  assert.equal(same.length, 1);
  assert.equal(new DataView(same[0].buffer).getInt16(0, true), -16384);
});

test('buffer: frames across a storage chunk boundary; the tail from a frame as a WAV', async () => {
  const b = new DictationBuffer();
  for (let i = 1; i <= 3100; i++) b.append(frame(i));
  for (const seq of [1, 1499, 1500, 1501, 3000, 3001, 3100]) {
    assert.equal(new DataView(b.packet(seq)!).getInt16(4, true), seq);
  }
  const tail = b.wav(Infinity, 1499);
  assert.equal(tail.size, 44 + (3100 - 1498) * FRAME_BYTES);
  const v = new DataView(await tail.arrayBuffer());
  assert.equal(v.getInt16(44, true), 1499);
  assert.equal(v.getInt16(44 + 2 * FRAME_SAMPLES, true), 1500);
  assert.equal(v.getInt16(tail.size - 2, true), 3100);
});

test('batch route: a live dictation WAV is read directly (no decodeAudioData), 8 kHz upsampled', async () => {
  const { pcm16WavToMono16k } = await import('./chunkedTranscribe.ts');
  const b = new DictationBuffer();
  for (let i = 0; i < 50; i++) b.append(frame(16384));
  const w16 = pcm16WavToMono16k(await b.wav().arrayBuffer())!;
  assert.equal(w16.length, 50 * FRAME_SAMPLES);
  assert.equal(w16[0], 0.5);
  const w8 = pcm16WavToMono16k(await b.wav(1000).arrayBuffer())!;
  assert.equal(w8.length, 50 * FRAME_SAMPLES);
  assert.equal(w8[10], 0.5);
  assert.equal(pcm16WavToMono16k(new ArrayBuffer(10)), null);
});
