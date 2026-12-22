/**
 * @fileoverview Live-call camera (liveCamera.ts) and its panel words
 * (liveCallPanel.ts), and the doc reader's frame lookup (captureFrames.ts):
 * the pure parts. Frame size limits, the data-channel pieces (the bridge's
 * live_frames.py reassembles them), the remembered per-device choice.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { frameSize, framePieces, cameraErrorMessage, MAX_LONG_SIDE, MIN_SHORT_SIDE, wantsCamera, rememberCamera } from './liveCamera.ts';
import { recordingLabel, RECORDING_NOTICE } from './liveCallPanel.ts';
import { frameIndexAt } from '../../rightDrawer/captureFrames.ts';

describe('frameSize', () => {
  it('caps the long side at 768 and keeps the aspect', () => {
    assert.deepEqual(frameSize(1280, 720), { w: 796, h: 448 });   // 768 would make the short side 432 < 448
    assert.deepEqual(frameSize(1024, 768), { w: 768, h: 576 });
    assert.deepEqual(frameSize(720, 1280), { w: 448, h: 796 });   // portrait phone
    assert.deepEqual(frameSize(1920, 1440), { w: 768, h: 576 });
  });
  it('never below 448 on the short side, never upscaled', () => {
    for (const [w, h] of [[1280, 720], [1920, 1080], [3000, 1000], [640, 480]]) {
      const out = frameSize(w, h);
      assert.ok(Math.min(out.w, out.h) >= Math.min(MIN_SHORT_SIDE, Math.min(w, h)), `${w}x${h}`);
      assert.ok(out.w <= w && out.h <= h);
    }
    assert.deepEqual(frameSize(640, 480), { w: 640, h: 480 });
    assert.deepEqual(frameSize(320, 240), { w: 320, h: 240 });
    assert.ok(Math.max(...Object.values(frameSize(1024, 1024))) <= MAX_LONG_SIDE);
    assert.deepEqual(frameSize(0, 0), { w: 0, h: 0 });
  });
});

describe('framePieces', () => {
  it('splits one frame into ordered pieces that concatenate back', () => {
    const b64 = 'A'.repeat(40_001);
    const pieces = framePieces(7, b64);
    assert.equal(pieces.length, 3);
    assert.deepEqual(pieces.map((p) => [p.type, p.id, p.part, p.parts]), [
      ['live-frame', 7, 0, 3], ['live-frame', 7, 1, 3], ['live-frame', 7, 2, 3],
    ]);
    assert.equal(pieces.map((p) => p.data).join(''), b64);
    assert.equal(framePieces(1, 'abc').length, 1);
  });
});

describe('camera choice + words', () => {
  it('is off unless this device turned it on (storage may be missing)', () => {
    const mem = new Map<string, string>();
    (globalThis as any).localStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v) };
    assert.equal(wantsCamera(), false);
    rememberCamera(true);
    assert.equal(wantsCamera(), true);
    rememberCamera(false);
    assert.equal(wantsCamera(), false);
    delete (globalThis as any).localStorage;
    assert.equal(wantsCamera(), false);
  });
  it('says plainly what happened and that the call goes on', () => {
    assert.match(cameraErrorMessage({ name: 'NotAllowedError' }), /permission was denied.*audio only/);
    assert.match(cameraErrorMessage({ name: 'NotFoundError' }), /No camera/);
    assert.match(cameraErrorMessage(new Error('x')), /audio only/);
    assert.equal(recordingLabel('on'), 'Recording');
    assert.equal(recordingLabel('off', 'the recording could not be started'), 'Not recording: the recording could not be started');
    assert.equal(recordingLabel('pending'), 'Starting recording…');
    assert.match(RECORDING_NOTICE, /^Live calls are recorded/);
  });
});

describe('frameIndexAt (doc reader scrubber)', () => {
  const frames = [{ t_ms: 1000 }, { t_ms: 2000 }, { t_ms: 3000 }, { t_ms: 7000 }];
  it('is the newest frame at or before the audio time', () => {
    assert.equal(frameIndexAt(frames, 0), 0);
    assert.equal(frameIndexAt(frames, 1000), 0);
    assert.equal(frameIndexAt(frames, 2999), 1);
    assert.equal(frameIndexAt(frames, 5000), 2);
    assert.equal(frameIndexAt(frames, 99_000), 3);
    assert.equal(frameIndexAt([], 5), -1);
  });
});

import { facingOf, mirroredFor, nextCameraId, isSending, SENDING_WINDOW_MS, CAMERA_OFF_MESSAGE } from './liveCamera.ts';
import { SNAPSHOT_NOTE } from './agentPresence.ts';

describe('camera switch, mirroring and the sending cue', () => {
  it('mirrors a camera facing the user, not one facing away', () => {
    assert.equal(facingOf({ facingMode: 'user' }), 'user');
    assert.equal(facingOf({ facingMode: 'environment' }), 'environment');
    assert.equal(facingOf({}, 'FaceTime HD Camera'), 'user', 'a desktop webcam says nothing: it faces the user');
    assert.equal(facingOf({}, 'Back Camera'), 'environment');
    assert.equal(facingOf(null, 'camera2 1, facing back'), 'environment');
    assert.equal(mirroredFor('user'), true);
    assert.equal(mirroredFor('environment'), false);
  });
  it('switches to the next camera, wrapping; none when there is only one', () => {
    assert.equal(nextCameraId(['front', 'back'], 'front'), 'back');
    assert.equal(nextCameraId(['front', 'back'], 'back'), 'front');
    assert.equal(nextCameraId(['a', 'b', 'c'], 'c'), 'a');
    assert.equal(nextCameraId(['a', 'b'], null), 'a');
    assert.equal(nextCameraId(['a', 'b'], 'gone'), 'a');
    assert.equal(nextCameraId(['only'], 'only'), null);
    assert.equal(nextCameraId(['', ''], null), null, 'ids hidden before permission are no cameras');
  });
  it('says "sending" only while frames are going out', () => {
    assert.equal(isSending(0, 5000), false);
    assert.equal(isSending(1000, 1000 + SENDING_WINDOW_MS), true);
    assert.equal(isSending(1000, 1001 + SENDING_WINDOW_MS), false);
  });
  it('tells the bridge to forget frames when the camera goes off', () => {
    assert.deepEqual({ ...CAMERA_OFF_MESSAGE }, { type: 'live-camera-off' });
    assert.match(SNAPSHOT_NOTE, /one snapshot a second.*not video/);
  });
});

import { idleWarningLabel, KEEPALIVE_MESSAGE } from './liveCallPanel.ts';

describe('the idle warning', () => {
  it('counts down in whole seconds and says what Keep going sends', () => {
    assert.equal(idleWarningLabel(60), 'Call ends in 60 s');
    assert.equal(idleWarningLabel(0.2), 'Call ends in 1 s');
    assert.equal(idleWarningLabel(0), 'Call ending…');
    assert.deepEqual({ ...KEEPALIVE_MESSAGE }, { type: 'live-keepalive' });
  });
});
