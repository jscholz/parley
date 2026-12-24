import * as capture from './capture.ts';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { withPreferredMic, isMissingDeviceError } from './capture.ts';

// Regression: the Settings "Input" picker saved micDevice but
// no capture path ever consumed it — getUserMedia always ran on the OS
// default input. These pin the constraint-merge + fallback classifier
// that route the selection through capture.acquire().

it('withPreferredMic merges an exact deviceId into caller constraints', () => {
  const dsp = { echoCancellation: true, noiseSuppression: false, autoGainControl: false };
  const merged = withPreferredMic(dsp, 'abc123');
  assert.deepEqual(merged, { ...dsp, deviceId: { exact: 'abc123' } });
  // Caller's object must not be mutated — modes reuse their constraint
  // literals across acquisitions.
  assert.equal('deviceId' in dsp, false);
});

it('withPreferredMic is a no-op for the empty ("Default") selection', () => {
  const dsp = { echoCancellation: false, noiseSuppression: false, autoGainControl: true };
  assert.equal(withPreferredMic(dsp, ''), dsp);
});

it('isMissingDeviceError accepts only the vanished-device shapes', () => {
  assert.equal(isMissingDeviceError({ name: 'OverconstrainedError' }), true);
  assert.equal(isMissingDeviceError({ name: 'NotFoundError' }), true);
  // Permission denials and everything else must surface to the caller,
  // never silently retry on the default device.
  assert.equal(isMissingDeviceError({ name: 'NotAllowedError' }), false);
  assert.equal(isMissingDeviceError({ name: 'TypeError' }), false);
  assert.equal(isMissingDeviceError(undefined), false);
});


it('meeting protection covers starting, paused and interrupted periods without a stream', () => {
  capture.setMeetingChecks(() => true, () => false);
  try {
    assert.match(capture.meetingBlocks(), /Stop the meeting/);
    assert.equal(capture.meetingBlocks(true), null);
    capture.setMeetingChecks(() => false, () => true);
    assert.match(capture.meetingBlocks(true), /Finish using/);
    assert.equal(capture.meetingBlocks(), null);
  } finally {
    capture.setMeetingChecks(() => false, () => false);
  }
});

it('only the recorder releases the original track, including when the agent uses a separate input', async t => {
  const stopped: string[] = [];
  const requests: MediaStreamConstraints[] = [];
  const track = (name: string) => ({ readyState: 'live', stop: () => stopped.push(name) });
  const original = { ...track('recorder'), clone: () => track('clone') };
  Object.assign(navigator, { mediaDevices: { async getUserMedia(options: MediaStreamConstraints) {
    requests.push(options);
    const input = requests.length === 1 ? original : track('server');
    return { getTracks: () => [input], getAudioTracks: () => [input] };
  } } });
  const warn = t.mock.method(console, 'warn', () => {});
  const stream = await capture.acquire('meeting', { echoCancellation: false });
  try {
    for (const owner of ['webrtc', 'listen', 'memo']) capture.release(owner);
    assert.equal(warn.mock.callCount(), 3);
    assert.equal(capture.getActiveStream(), stream);
    assert.deepEqual(stopped, []);
    const shared = await capture.borrowTrack('meeting');
    shared.release();
    assert.equal(requests.length, 1);
    const server = await capture.borrowTrack('meeting-server');
    server.release();
    assert.deepEqual(requests[1].audio, { echoCancellation: true, noiseSuppression: false, autoGainControl: false });
    assert.deepEqual(stopped, ['clone', 'server']);
  } finally {
    capture.release('meeting');
  }
  assert.deepEqual(stopped, ['clone', 'server', 'recorder']);
});

// 2026-12-24: Chrome's "default" entry delivered nothing for a Bluetooth
// speakerphone with the laptop lid closed, while the same device opened by
// id worked. "Default" therefore opens the device the default entry names.
it('Default opens the real device behind the browser default entry', () => {
  const dev = (deviceId: string, groupId: string, kind = 'audioinput') => ({ deviceId, groupId, kind }) as any;
  assert.equal(capture.concreteDefaultMic([dev('default', 'g2'), dev('built-in', 'g1'), dev('speakerphone', 'g2'), dev('default', 'g9', 'audiooutput')]), 'speakerphone');
  assert.equal(capture.concreteDefaultMic([dev('default', 'g2'), dev('communications', 'g2'), dev('speakerphone', 'g2')]), 'speakerphone');
  // No default entry (Safari, iOS), no permission yet (blank group), or an ambiguous group: leave it to the browser.
  assert.equal(capture.concreteDefaultMic([dev('built-in', 'g1')]), '');
  assert.equal(capture.concreteDefaultMic([dev('default', ''), dev('', '')]), '');
  assert.equal(capture.concreteDefaultMic([dev('default', 'g2'), dev('a', 'g2'), dev('b', 'g2')]), '');
});

it('openMicrophone asks for the default device by id and falls back when it has gone', async () => {
  const asked: any[] = [];
  const saved = (navigator as any).mediaDevices;
  Object.assign(navigator, { mediaDevices: {
    async enumerateDevices() { return [{ kind: 'audioinput', deviceId: 'default', groupId: 'g2' }, { kind: 'audioinput', deviceId: 'speakerphone', groupId: 'g2' }]; },
    async getUserMedia(options: any) {
      asked.push(options.audio.deviceId ?? null);
      if (asked.length === 1) throw Object.assign(new Error('gone'), { name: 'NotFoundError' });
      return { getTracks: () => [], getAudioTracks: () => [] };
    },
  } });
  try {
    await capture.openMicrophone({ echoCancellation: false }, '');
    assert.deepEqual(asked, [{ exact: 'speakerphone' }, null]);
  } finally { Object.assign(navigator, { mediaDevices: saved }); }
});

it('a raw microphone that delivers nothing is reopened processed, once per device', async () => {
  const asked: any[] = [];
  const savedDevices = (navigator as any).mediaDevices;
  const savedCtx = (globalThis as any).AudioContext;
  let silent = true;
  (globalThis as any).AudioContext = class {
    state = 'running';
    createAnalyser() { return { fftSize: 0, getFloatTimeDomainData: (buf: Float32Array) => buf.fill(silent ? 0 : 0.01) }; }
    createMediaStreamSource() { return { connect() {} }; }
    async close() {}
  };
  Object.assign(navigator, { mediaDevices: {
    async enumerateDevices() { return []; },
    async getUserMedia(options: any) {
      asked.push(options.audio.echoCancellation);
      return { getTracks: () => [{ stop() {} }], getAudioTracks: () => [{}] };
    },
  } });
  try {
    await capture.openMicrophone({ echoCancellation: false }, 'dead-raw-device');
    assert.deepEqual(asked, [false, true]);
    // Remembered: the next acquisition goes straight to the processed path.
    await capture.openMicrophone({ echoCancellation: false }, 'dead-raw-device');
    assert.deepEqual(asked, [false, true, true]);
    // A device with a noise floor keeps its raw stream.
    silent = false;
    await capture.openMicrophone({ echoCancellation: false }, 'live-raw-device');
    assert.deepEqual(asked, [false, true, true, false]);
  } finally {
    Object.assign(navigator, { mediaDevices: savedDevices });
    (globalThis as any).AudioContext = savedCtx;
  }
});
