/**
 * @fileoverview The camera's lifecycle under races (reviews of 2026-12-20:
 * live #1, duplex #1 and #6): a stop while the camera is still coming up,
 * a double start, a stop during a switch, and a switch where neither
 * camera starts. Fake getUserMedia / enumerateDevices whose answers the
 * test releases by hand. Strip-only TS.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as camera from './liveCamera.ts';

interface FakeTrack extends EventTarget { muted: boolean; readyState: string; stopped: boolean; kind: string; label: string; stop(): void; getSettings(): any; }
interface FakeStream { id: number; tracks: FakeTrack[]; getTracks(): FakeTrack[]; getVideoTracks(): FakeTrack[] }

let nextStream = 1;
function stream(deviceId = 'front'): FakeStream {
  const t: FakeTrack = Object.assign(new EventTarget(), {
    muted: false, readyState: 'live',
    stopped: false, kind: 'video', label: deviceId,
    stop() { this.stopped = true; },
    getSettings: () => ({ deviceId, facingMode: deviceId === 'back' ? 'environment' : 'user' }),
  });
  const s: FakeStream = { id: nextStream++, tracks: [t], getTracks: () => s.tracks, getVideoTracks: () => s.tracks };
  return s;
}
const live = (all: FakeStream[]) => all.filter((s) => s.tracks.some((t) => !t.stopped));

/** A deferred answer the test resolves or rejects when it wants. */
function deferred<T>(): { p: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void; let reject!: (e: unknown) => void;
  const p = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { p, resolve, reject };
}

let pendingGum: Array<{ constraints: any; d: ReturnType<typeof deferred<FakeStream>> }> = [];
let pendingEnum: Array<ReturnType<typeof deferred<any[]>>> = [];
let made: FakeStream[] = [];
let sent: Array<Record<string, unknown>> = [];
let intervals = 0;

beforeEach(() => {
  pendingGum = []; pendingEnum = []; made = []; sent = [];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: (constraints: any) => { const d = deferred<FakeStream>(); pendingGum.push({ constraints, d }); return d.p; },
        enumerateDevices: () => { const d = deferred<any[]>(); pendingEnum.push(d); return d.p; },
      },
    },
  });
  (globalThis as any).document = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: (tag: string) => tag === 'video'
      ? { muted: false, playsInline: false, srcObject: null, videoWidth: 0, videoHeight: 0, play: async () => {} }
      : { width: 0, height: 0, getContext: () => null, toDataURL: () => '' },
  });
  const realSet = globalThis.setInterval;
  (globalThis as any).setInterval = (fn: () => void, ms: number) => { intervals += 1; const h = realSet(fn, ms); (h as any).unref?.(); return h; };
  camera._setDepsForTest({ send: (m) => { sent.push(m); return true; }, mode: () => 'live' });
  camera.stop();          // a clean module between tests
  sent = [];
});

async function settle(): Promise<void> { for (let i = 0; i < 10; i++) await Promise.resolve(); }
async function answerGum(i = pendingGum.length - 1, deviceId = 'front'): Promise<FakeStream> {
  const s = stream(deviceId);
  made.push(s);
  pendingGum[i].d.resolve(s);
  await settle();
  return s;
}

describe('camera lifecycle races', () => {
  it('a hang-up while the camera is still coming up leaves no camera on (live #1)', async () => {
    const states: boolean[] = [];
    const started = camera.start({ onState: (on) => states.push(on) });
    await settle();
    assert.equal(pendingGum.length, 1);
    assert.equal(camera.isActive(), true, 'on its way');
    camera.stop();                                  // the call ended
    assert.deepEqual(sent, [{ type: 'live-camera-off' }]);
    await answerGum();                              // the permission prompt answers late
    assert.equal(await started, false);
    assert.equal(camera.isOn(), false);
    assert.deepEqual(live(made), [], 'the late stream is stopped at once');
    assert.ok(!states.includes(true), 'never reported on');
  });

  it('a second start while the first is pending does not open a second camera', async () => {
    const a = camera.start({});
    const b = camera.start({});
    await settle();
    assert.equal(pendingGum.length, 1, 'serialized: one acquisition at a time');
    await answerGum(0);
    assert.equal(await a, true);
    assert.equal(await b, true);                    // the second found it on
    assert.equal(pendingGum.length, 1);
    assert.equal(live(made).length, 1);
    camera.stop();
    assert.deepEqual(live(made), []);
  });

  it('stop during a switch (enumerating) keeps it off (duplex #1)', async () => {
    const s0 = camera.start({});
    await settle();
    await answerGum(0, 'front');
    assert.equal(await s0, true);
    const sw = camera.switchCamera();
    await settle();
    assert.equal(pendingEnum.length, 1);
    camera.stop();
    pendingEnum[0].resolve([{ kind: 'videoinput', deviceId: 'front' }, { kind: 'videoinput', deviceId: 'back' }]);
    assert.equal(await sw, false);
    await settle();
    assert.equal(pendingGum.length, 1, 'no new acquisition after the stop');
    assert.equal(camera.isOn(), false);
    assert.deepEqual(live(made), []);
  });

  it('stop during a switch (acquiring the next camera) releases it and tells the bridge', async () => {
    const s0 = camera.start({});
    await settle();
    await answerGum(0, 'front');
    await s0;
    sent = [];
    const sw = camera.switchCamera();
    await settle();
    pendingEnum[0].resolve([{ kind: 'videoinput', deviceId: 'front' }, { kind: 'videoinput', deviceId: 'back' }]);
    await settle();
    assert.equal(pendingGum.length, 2);
    assert.deepEqual(pendingGum[1].constraints.video.deviceId, { exact: 'back' });
    camera.stop();                                   // the old stream is already released for the switch
    assert.deepEqual(sent, [{ type: 'live-camera-off' }], 'the bridge still hears camera-off');
    await answerGum(1, 'back');
    assert.equal(await sw, false);
    assert.deepEqual(live(made), []);
  });

  it('a switch where neither camera starts ends with the camera properly off (duplex #6)', async () => {
    const previews: Array<unknown> = [];
    const errors: string[] = [];
    const s0 = camera.start({ onPreview: (s) => previews.push(s), onError: (m) => errors.push(m) });
    await settle();
    const first = await answerGum(0, 'front');
    await s0;
    sent = [];
    const sw = camera.switchCamera();
    await settle();
    pendingEnum[0].resolve([{ kind: 'videoinput', deviceId: 'front' }, { kind: 'videoinput', deviceId: 'back' }]);
    await settle();
    pendingGum[1].d.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    await settle();
    pendingGum[2].d.reject(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    assert.equal(await sw, false);
    assert.equal(camera.isOn(), false);
    assert.equal(camera.isActive(), false);
    assert.deepEqual(sent, [{ type: 'live-camera-off' }], 'the agent context is cleared');
    assert.equal(previews[previews.length - 1], null, 'the self-view is cleared');
    assert.ok(first.tracks[0].stopped);
    assert.match(errors.join(' '), /could not be switched/);
  });

  it('a stop with nothing on or pending says nothing to the bridge', () => {
    camera.stop();
    camera.stop();
    assert.deepEqual(sent, []);
  });
});

describe('camera interruptions', () => {
  for (const event of ['mute', 'ended']) {
    it('reopens the same camera on return after ' + event + ' and cancels a late result', async () => {
      const started = camera.start();
      await settle();
      const original = await answerGum(0, 'back');
      await started;
      (document as any).hidden = true;
      document.dispatchEvent(new Event('visibilitychange'));
      const track = original.tracks[0];
      if (event === 'mute') track.muted = true;
      else track.readyState = 'ended';
      track.dispatchEvent(new Event(event));
      await settle();
      assert.equal(pendingGum.length, 1);
      assert.equal(camera.isActive(), true);
      (document as any).hidden = false;
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
      assert.deepEqual(pendingGum[1].constraints.video.deviceId, { exact: 'back' });
      assert.deepEqual(sent, []);
      if (event === 'mute') camera.stop();
      await answerGum(1, 'back');
      assert.ok(track.stopped);
      assert.equal(camera.isOn(), event === 'ended');
      assert.equal(live(made).length, event === 'ended' ? 1 : 0);
      camera.stop();
    });
  }

  it('does not reopen after camera off while hidden', async () => {
    const started = camera.start();
    await settle();
    const s = await answerGum();
    await started;
    (document as any).hidden = true;
    s.tracks[0].readyState = 'ended';
    s.tracks[0].dispatchEvent(new Event('ended'));
    camera.stop();
    (document as any).hidden = false;
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    assert.equal(pendingGum.length, 1);
    assert.deepEqual(live(made), []);
  });
});
