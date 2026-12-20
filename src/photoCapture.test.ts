/**
 * @fileoverview photoCapture.ts, the pure parts: output size, file name,
 * error words, and the camera session's close-during-acquire guarantee.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { captureSize, photoFileName, photoErrorMessage, createCameraSession } from './photoCapture.ts';
import type { MediaDevicesLike } from './photoCapture.ts';

function fakeStream() {
  const track = { stopped: false, stop() { this.stopped = true; } };
  return { track, stream: { getTracks: () => [track] } as unknown as MediaStream };
}

describe('captureSize', () => {
  it('caps the long side at 2048 and keeps the aspect', () => {
    assert.deepEqual(captureSize(4096, 3072), { w: 2048, h: 1536 });
    assert.deepEqual(captureSize(3000, 4000), { w: 1536, h: 2048 });
  });
  it('never upscales; empty stays empty', () => {
    assert.deepEqual(captureSize(1280, 720), { w: 1280, h: 720 });
    assert.deepEqual(captureSize(0, 720), { w: 0, h: 0 });
  });
});

describe('photoFileName / photoErrorMessage', () => {
  it('stamps local time', () => {
    assert.equal(photoFileName(new Date(2026, 11, 20, 14, 3, 5)), 'photo-20261220-140305.jpg');
  });
  it('every message offers the file fallback', () => {
    for (const name of ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'Whatever']) {
      assert.match(photoErrorMessage({ name }), /choose a file instead/i);
    }
    assert.match(photoErrorMessage({ name: 'NotAllowedError' }), /blocked/);
  });
});

describe('createCameraSession', () => {
  it('stop() during an in-flight getUserMedia releases the stream that arrives late', async () => {
    const { track, stream } = fakeStream();
    let resolveGum: (s: MediaStream) => void = () => {};
    const md: MediaDevicesLike = {
      getUserMedia: () => new Promise((r) => { resolveGum = r; }),
      enumerateDevices: async () => [],
    };
    const session = createCameraSession(md);
    const p = session.start();
    session.stop();
    resolveGum(stream);
    assert.equal(await p, null);
    assert.equal(track.stopped, true);
    assert.equal(session.stream(), null);
  });
  it('a second start supersedes the first; only one stream lives', async () => {
    const a = fakeStream(); const b = fakeStream();
    const queue = [a.stream, b.stream];
    const resolvers: Array<(s: MediaStream) => void> = [];
    const md: MediaDevicesLike = {
      getUserMedia: () => new Promise((r) => { resolvers.push(r); queue.shift(); }),
      enumerateDevices: async () => [],
    };
    const session = createCameraSession(md);
    const p1 = session.start();
    const p2 = session.start('cam2');
    resolvers[0](a.stream); resolvers[1](b.stream);
    assert.equal(await p1, null);
    assert.equal(await p2, b.stream);
    assert.equal(a.track.stopped, true);
    assert.equal(b.track.stopped, false);
    session.stop();
    assert.equal(b.track.stopped, true);
  });
  it('a failure after stop() says nothing; a live failure reports', async () => {
    const errors: unknown[] = [];
    let reject: (e: unknown) => void = () => {};
    const md: MediaDevicesLike = {
      getUserMedia: () => new Promise((_r, j) => { reject = j; }),
      enumerateDevices: async () => [],
    };
    const session = createCameraSession(md, (e) => errors.push(e));
    const p = session.start();
    session.stop();
    reject({ name: 'NotAllowedError' });
    assert.equal(await p, null);
    assert.equal(errors.length, 0);
    const p2 = session.start();
    reject({ name: 'NotFoundError' });
    assert.equal(await p2, null);
    assert.equal(errors.length, 1);
  });
  it('inputs() lists only video inputs', async () => {
    const md: MediaDevicesLike = {
      getUserMedia: async () => fakeStream().stream,
      enumerateDevices: async () => [
        { kind: 'videoinput', deviceId: 'a' }, { kind: 'audioinput', deviceId: 'm' }, { kind: 'videoinput', deviceId: 'b' },
      ] as MediaDeviceInfo[],
    };
    assert.deepEqual(await createCameraSession(md).inputs(), ['a', 'b']);
  });
});
