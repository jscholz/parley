import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as rtc from './realtime.ts';
import { acquire, release, currentOwner, meetingBlocks, setMeetingChecks } from '../shared/capture.ts';
import { createRtcVoiceLink } from './rtcVoiceLink.ts';

let peer: Peer;
class Peer extends EventTarget {
  closed = false;
  constructor() { super(); peer = this; }
  addTransceiver() { return { sender: { replaceTrack: async () => {} } }; }
  createDataChannel() { return new EventTarget(); }
  async createOffer() { return {}; }
  async setLocalDescription() {}
  async setRemoteDescription() {}
  close() { this.closed = true; }
}
const track = { stop() {}, getSettings() { return {}; } };
class Stream {
  getAudioTracks() { return [track]; }
  getTracks() { return [track]; }
}
const denied = async () => { throw Error('permission denied'); };
let offers = 0;
Object.assign(globalThis, {
  window: new EventTarget(), RTCPeerConnection: Peer, MediaStream: Stream,
  fetch: async (url: string) => {
    if (String(url).endsWith('/rtc/offer')) offers++;
    return Response.json({ peer_id: 'test' });
  },
});
Object.assign(navigator, { mediaDevices: { getUserMedia: denied } });
for (const next of ['ios', 'call', 'dictation', 'memo', 'listen', 'meeting']) {
  it('End abandons the unanswered prompt before ' + next, async () => {
    const ios = next === 'ios';
    if (ios) Object.assign(window, { matchMedia: () => ({ matches: true }) });
    let grant!: (s: MediaStream) => void;
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { grant = resolve; });
    const opening = assert.rejects(rtc.open('talk'), rtc.SetupCancelled);
    await new Promise(r => setImmediate(r));
    await rtc.close();
    await opening;
    let stops = 0;
    const late = { stop() { stops++; } };
    const finish = () => grant({ getTracks: () => [late, late], getAudioTracks: () => [late] } as unknown as MediaStream);
    const owner = ios ? 'memo' : next;
    const provider = new rtc.WebRTCSTTProvider();
    try {
      assert.equal(meetingBlocks(true), null);
      navigator.mediaDevices.getUserMedia = async () => new Stream() as unknown as MediaStream;
      if (next === 'call') await rtc.open('talk');
      else if (next === 'dictation') await provider.start();
      else await acquire(owner, {});
      const expected = next === 'call' || next === 'dictation' ? 'webrtc' : owner;
      assert.equal(currentOwner(), expected);
      finish();
      await new Promise(r => setImmediate(r));
      assert.equal(stops, 2);
      assert.equal(currentOwner(), expected);
    } finally {
      finish();
      await new Promise(r => setImmediate(r));
      if (ios) Reflect.deleteProperty(window, 'matchMedia');
      await provider.stop();
      await rtc.close();
      release(owner);
      navigator.mediaDevices.getUserMedia = denied;
    }
  });
}


for (const mode of ['live', 'talk', 'stream'] as const) {
  it(mode + ' rejects denied mic', async () => {
    await assert.rejects(rtc.open(mode), /permission denied/);
    assert.equal(rtc.isOpen(), false);
  });
  it(mode + ' rejects a busy mic without releasing the incumbent', async () => {
    navigator.mediaDevices.getUserMedia = async () => new Stream() as unknown as MediaStream;
    await acquire('memo', {});
    try {
      await assert.rejects(rtc.open(mode), /already held by memo/);
      assert.equal(currentOwner(), 'memo');
    } finally {
      release('memo');
      navigator.mediaDevices.getUserMedia = denied;
    }
  });
  it(mode + ' rejects a failed offer', async () => {
    const previous = globalThis.fetch;
    globalThis.fetch = async () => new Response('busy', { status: 503 });
    navigator.mediaDevices.getUserMedia = async () => new Stream() as unknown as MediaStream;
    try {
      await assert.rejects(rtc.open(mode), /offer 503: busy/);
      assert.equal(currentOwner(), null);
    } finally {
      globalThis.fetch = previous;
      navigator.mediaDevices.getUserMedia = denied;
    }
  });
  it(mode + ' rejects teardown during negotiation', async () => {
    navigator.mediaDevices.getUserMedia = async () => new Stream() as unknown as MediaStream;
    try {
      const opening = rtc.open(mode);
      const closing = rtc.close();
      await assert.rejects(opening);
      await closing;
    } finally { navigator.mediaDevices.getUserMedia = denied; }
  });
}

it('failed dictation restores the listener and allows retry', async () => {
  const provider = new rtc.WebRTCSTTProvider();
  const listener = () => {};
  for (const saved of [listener, null]) {
    rtc.setDataChannelListener(saved);
    await assert.rejects(provider.start(), /permission denied/);
    assert.equal(rtc.getDataChannelListener(), saved);
  }
});

it('close shuts down playback and signaling before the permission prompt settles', async () => {
  let grant: (stream: MediaStream) => void;
  const prompt = new Promise<MediaStream>(resolve => { grant = resolve; });
  navigator.mediaDevices.getUserMedia = () => prompt;
  offers = 0;
  const opening = assert.rejects(rtc.open('talk'));
  const closing = rtc.close();
  try {
    assert.ok(peer.closed);
    let received = false;
    peer.dispatchEvent(Object.defineProperty(new Event('track'), 'track', {
      get() { received = true; return { kind: 'audio' }; },
    }));
    assert.equal(received, false);
    await opening;
    assert.equal(offers, 0);
  } finally {
    grant(new Stream() as unknown as MediaStream);
    await closing;
    await new Promise(r => setImmediate(r));
    assert.equal(currentOwner(), null);
    navigator.mediaDevices.getUserMedia = denied;
  }
});

it('peer construction failure cannot strand microphone ownership', async () => {
  Object.assign(globalThis, { RTCPeerConnection: class { constructor() { throw Error('no peer'); } } });
  navigator.mediaDevices.getUserMedia = async () => new Stream() as unknown as MediaStream;
  try {
    await assert.rejects(rtc.open('talk'), /no peer/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(currentOwner(), null);
  } finally {
    Object.assign(globalThis, { RTCPeerConnection: Peer });
    navigator.mediaDevices.getUserMedia = denied;
  }
});

it('call signaling keeps call errors even with an abort signal', async () => {
  const link = createRtcVoiceLink({ kind: 'call', live: false, state() {} });
  const previous = globalThis.fetch;
  globalThis.fetch = async () => new Response('busy', { status: 503 });
  try {
    await assert.rejects(link.negotiate(() => ({})), /offer 503: busy/);
  } finally {
    globalThis.fetch = previous;
    await link.close();
  }
});

it('busy calls refuse before announcing any presence state', async () => {
  const events: string[] = [];
  rtc.setStateListener(state => events.push(state));
  setMeetingChecks(() => true, () => false);
  try {
    for (const mode of ['live', 'talk', 'stream'] as const) {
      await assert.rejects(rtc.open(mode), /Stop the meeting/);
    }
    assert.deepEqual(events, []);
  } finally {
    setMeetingChecks(() => false, () => false);
  }
});

it('offer failure returns during a stalled prompt and releases a late grant', { timeout: 2000 }, async () => {
  const previous = globalThis.fetch;
  let resolve!: (s: MediaStream) => void;
  let stopped = 0;
  navigator.mediaDevices.getUserMedia = () => new Promise(r => { resolve = r; });
  globalThis.fetch = async () => new Response('busy', { status: 503 });
  try {
    await assert.rejects(rtc.open('talk'), /offer 503/);
    assert.equal(meetingBlocks(true), null);
    await rtc.close();
    assert.equal(currentOwner(), null);

    const late = { stop() { stopped++; } };
    resolve({ getTracks: () => [late], getAudioTracks: () => [late] } as unknown as MediaStream);
    await new Promise(r => setImmediate(r));
    assert.equal(stopped, 1);
    globalThis.fetch = previous;
    navigator.mediaDevices.getUserMedia = async () => new Stream() as unknown as MediaStream;
    await rtc.open('talk');
    assert.ok(rtc.getMicStream());
    assert.ok(currentOwner());
  } finally {
    globalThis.fetch = previous;
    navigator.mediaDevices.getUserMedia = denied;
    await rtc.close();
  }
});

it('empty microphone streams fail setup and release the slot', async () => {
  navigator.mediaDevices.getUserMedia = async () => ({ getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream);
  try {
    await assert.rejects(rtc.open('live'), /microphone/i);
    assert.equal(currentOwner(), null);
  } finally {
    navigator.mediaDevices.getUserMedia = denied;
    await rtc.close();
  }
});

for (const mode of ['live', 'talk', 'stream'] as const) {
  it(mode + ' accepts a permission grant after 40 seconds', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let grant!: (stream: MediaStream) => void;
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { grant = resolve; });
    try {
      const opening = rtc.open(mode);
      await new Promise(r => setImmediate(r));
      t.mock.timers.tick(40_000);
      await new Promise(r => setImmediate(r));
      assert.equal(rtc.currentMode(), mode);
      grant(new Stream() as unknown as MediaStream);
      await opening;
      assert.ok(rtc.getMicStream());
    } finally {
      navigator.mediaDevices.getUserMedia = denied;
      await rtc.close();
    }
  });
}

it('a late answer releases its own server peer even when fetch ignores abort', async () => {
  const previous = globalThis.fetch;
  const closed: string[] = [];
  let answer!: (response: Response) => void;
  const link = createRtcVoiceLink({ kind: 'call', live: false, state() {} });
  try {
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith('/rtc/offer')) return new Promise<Response>(resolve => { answer = resolve; });
      if (String(url).endsWith('/rtc/close')) closed.push(JSON.parse(String(init.body)).peer_id);
      return Response.json({});
    };
    const negotiating = link.negotiate(() => ({}));
    await new Promise(resolve => setImmediate(resolve));
    await link.close();
    answer(Response.json({ peer_id: 'late' }));
    await negotiating;
    assert.deepEqual(closed, ['late']);
  } finally {
    globalThis.fetch = previous;
    await link.close();
  }
});

it('End aborts the offer and settles both promises without waiting for permission', { timeout: 2000 }, async () => {
  const previous = globalThis.fetch;
  let signal!: AbortSignal;
  navigator.mediaDevices.getUserMedia = () => new Promise(() => {});
  try {
    globalThis.fetch = async (url, init) => {
      if (!String(url).endsWith('/rtc/offer')) return Response.json({});
      signal = init!.signal!;
      return new Promise<Response>(() => {});
    };
    const opening = assert.rejects(rtc.open('talk'), /closed|cancelled/i);
    while (!signal) await new Promise(r => setImmediate(r));
    await rtc.close();
    assert.ok(signal.aborted);
    await opening;
    assert.equal(currentOwner(), null);
  } finally {
    globalThis.fetch = previous;
    navigator.mediaDevices.getUserMedia = denied;
    await rtc.close();
  }
});

it('meeting times out at 15 seconds, aborting the offer and releasing the clone', async t => {
  const { joinMeeting } = await import('./meetingAgent.ts');
  const offerTimeout = t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let stopped = 0;
  const original = { readyState: 'live', stop() {}, clone: () => ({ ...track, stop() { stopped++; } }) };
  Object.assign(globalThis, { Audio: class {} });
  navigator.mediaDevices.getUserMedia = async () => ({
    getTracks: () => [original], getAudioTracks: () => [original],
  } as unknown as MediaStream);
  let signal!: AbortSignal;
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    signal = init.signal!;
    return new Promise(() => {});
  });
  const lifetime = new AbortController();
  const errors: string[] = [];
  try {
    await acquire('meeting', {});
    joinMeeting(lifetime.signal, 'meeting', {
      shareMic: true, chat: 'chat', startedAt: Date.now(), name: 'agent', muted: false,
      onMuteToggle() {}, onMuted() {}, indicate() {}, onChannel() {}, status() {},
      unavailable(reason) { errors.push(reason); },
    });
    await new Promise(r => setImmediate(r));
    assert.equal(offerTimeout.mock.calls[0]?.arguments[0], 15_000);
    t.mock.timers.tick(14_999);
    assert.equal(signal.aborted, false);
    assert.deepEqual(errors, []);
    t.mock.timers.tick(1);
    assert.deepEqual(errors, ['connection timed out']);
    assert.equal(signal.aborted, true);
    assert.equal(stopped, 1);
    assert.equal(currentOwner(), 'meeting');
  } finally {
    lifetime.abort();
    release('meeting');
    navigator.mediaDevices.getUserMedia = denied;
    Reflect.deleteProperty(globalThis, 'Audio');
  }
});
