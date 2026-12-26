import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const fixtures = JSON.parse(readFileSync('contracts/voice-events-fixtures.json', 'utf8'))
  .filter(c => c.direction === 'bridge');
const recordings: Record<string, string[]> = JSON.parse(readFileSync('audio-bridge/tests/voice-wire.json', 'utf8'));
const noop = () => {};
const rows: any[] = [];
const notices: string[] = [];
let cuts = 0;
let working = false;
let speaking = false;
let refresh: () => void;
mock.module('../src/toast.ts', { namedExports: { toast: text => notices.push(text) } });
mock.module('../src/transcript/store.ts', { namedExports: {
  receiveSpeech: (chat, key, item, event) => rows.push({ chat, key, item, event }),
  markTurnLifecycleBackend: noop, endSpeech: noop, tickSpeech: (_chat, _now, _audible, cut) => { if (cut) cuts++; },
} });
mock.module('../src/audio/realtime/agentPresence.ts', { namedExports: {
  watchPresence(_chat, _stream, callback) {
    refresh = () => callback({ level: 0, speaking: false, audible: false });
    return noop;
  },
  resolvePresence(_source, signals) {
    working = signals.working;
    speaking = signals.speaking;
    return 'listening';
  },
  update: noop, open: noop, recording: noop, idleWarning: noop, hide: noop,
} });
const rtc = await import('../src/audio/realtime/realtime.ts');
const voice = await import('../src/audio/realtime/liveVoice.ts');
const panel = await import('../src/audio/realtime/liveCallPanel.ts');

const sent: any[] = [];
let channel: RTCDataChannel;
let remote;
class Peer extends EventTarget {
  addTransceiver() { return { sender: { replaceTrack: noop } }; }
  createDataChannel() {
    channel = Object.assign(new EventTarget(), {
      readyState: 'open', send: (data: string) => sent.push(JSON.parse(data)),
    }) as unknown as RTCDataChannel;
    return channel;
  }
  async createOffer() { return {}; }
  async setLocalDescription() {}
  async setRemoteDescription(answer) { remote = answer; }
  async getStats() { return []; }
  close() {}
}
const answer = fixtures.find(c => c.name === 'answer').wire;
Object.assign(globalThis, {
  document: Object.assign(new EventTarget(), { getElementById: () => null }),
  window: new EventTarget(), RTCPeerConnection: Peer, fetch: async (url: string) => Response.json(String(url).endsWith('/rtc/offer') ? answer : {}),
});
Object.assign(navigator, { mediaDevices: { async getUserMedia() {
  const track = { getSettings: () => ({}), stop: noop };
  return { getAudioTracks: () => [track], getTracks: () => [track] };
} } });

test('web handler effects for bridge fixtures and recorded wire sequences', async t => {
  const stopVoice = rtc.tapEnvelopes(voice.onEvent);
  const stopPanel = rtc.tapEnvelopes(panel.onEnvelope);
  t.after(async () => {
    stopVoice(); stopPanel(); panel.hide(); voice.end(); await rtc.close();
  });
  await rtc.open('live', { chatId: 'chat', liveCallSave: 'full' });
  assert.deepEqual(remote, { type: 'answer', sdp: answer.sdp });
  voice.begin();
  const emit = (data: string) => channel.dispatchEvent(new MessageEvent('message', { data }));
  let open = 0;
  for (const [name, frames] of Object.entries({
    fixtures: fixtures.filter(c => c.name !== 'answer').map(c => JSON.stringify(c.wire)),
    ...recordings,
  })) {
    for (const data of frames) {
      const ev = JSON.parse(data);
      const before = { rows: rows.length, cuts, notices: notices.length, sent: sent.length };
      const wasWorking = working;
      // Hand-overs out: working while any is (a steer restart's new one starts before the old one ends).
      if (ev.type === 'live-state' && (ev.state === 'connecting' || ev.state === 'reconnecting')) open = 0;
      if (ev.type === 'live-delegation') {
        if (ev.state === 'started') open++;
        else if (ev.state !== 'answering') open = Math.max(0, open - 1);
      }
      emit(data);
      refresh();
      const context = name + ' ' + ev.type;
      switch (ev.type) {
        case 'live-state':
          assert.equal(voice.ready(), ev.state === 'ready', context);
          if (ev.state === 'reconnecting') assert.equal(cuts, before.cuts + 1, context);
          break;
        case 'live-transcript':
          assert.equal(rows.length, before.rows + 1, context);
          assert.equal(rows.at(-1).chat, 'chat');
          assert.equal(rows.at(-1).item, ev.item_id);
          assert.deepEqual(rows.at(-1).event, ev, context);
          break;
        case 'live-delegation':
          // `answering` (a cue that the answer is about to be heard) leaves the working state alone.
          assert.equal(working, ev.state === 'answering' ? wasWorking : open > 0, context);
          assert.equal(voice.handoversOpen(), open, context);  // the one count the status line reads
          assert.equal(rows.length, before.rows, context);
          break;
        case 'live-playout': assert.equal(speaking, true, context); break;
        case 'live-interrupted':
          assert.equal(cuts, before.cuts + 1, context);
          assert.equal(speaking, false, context);
          break;
        case 'live-reply': case 'live-reply-end':
          // Socket group boundaries have no web playback or transcript effect.
          assert.deepEqual({ rows: rows.length, cuts, notices: notices.length, sent: sent.length }, before, context);
          break;
        case 'live-recording':
          assert.equal(panel._stateForTest().recording, ev.state === 'on' ? 'on' : 'off', context);
          break;
        case 'live-idle-warning': case 'live-idle-cleared':
          assert.equal(panel._stateForTest().idleWarning, ev.type === 'live-idle-warning', context);
          break;
        case 'live-camera':
          assert.equal(notices.length, before.notices + 1);
          assert.equal(notices.at(-1), 'The agent skipped some camera snapshots.');
          break;
      }
    }
  }
  emit('{"type":"live-playout","sent_ms":20,"reply_id":"last","at_sample":480}');
  emit('{"type":"live-interrupted"}');
  assert.equal(sent.at(-1).reply_id, 'last');
  assert.equal(sent.at(-1).queued_ms, 0);
  // A hand-over still out when the call ends is not counted on the next call.
  emit('{"type":"live-delegation","state":"started","request":"left open"}');
  assert.equal(voice.handoversOpen(), 1);
  voice.end();
  assert.equal(voice.handoversOpen(), 0);
});

test('meeting handler ignores malformed frames and handles the next invitation events', async t => {
  mock.module('../src/audio/shared/capture.ts', { namedExports: {
    borrowTrack: async () => ({ track: { getSettings: () => ({ echoCancellation: true }) }, release: noop }),
  } });
  Object.assign(globalThis, { Audio: class {} });
  const { joinMeeting } = await import('../src/audio/realtime/meetingAgent.ts');
  const life = new AbortController();
  t.after(() => life.abort());
  const statuses: string[] = [];
  const indicators: unknown[] = [];
  const failures: string[] = [];
  joinMeeting(life.signal, 'cap', {
    chat: 'room', name: 'Agent', startedAt: Date.now(), shareMic: false, muted: false,
    onChannel: noop, onMuted: noop, onMuteToggle: noop,
    status: value => statuses.push(value), indicate: (...args) => indicators.push(args),
    unavailable: reason => failures.push(reason),
  });
  await new Promise(resolve => setImmediate(resolve));
  const emit = (data: string) => channel.onmessage(new MessageEvent('message', { data }));
  const fixture = (name: string) => emit(JSON.stringify(fixtures.find(c => c.name === name).wire));
  for (const bad of ['{', 'null', '[]', '{"type":"live-state"}', '{"type":"live-future","state":"ended"}']) emit(bad);
  assert.deepEqual(statuses, []);
  fixture('reconnect');
  assert.deepEqual(statuses, ['Agent reconnecting…']);
  fixture('hold');
  assert.deepEqual(indicators.at(-1), ['held', true]);
  fixture('delegating');
  refresh();
  assert.equal(working, true);
  fixture('speech');
  assert.equal(rows.at(-1).key, 'live_dc_p:i');
  assert.equal(rows.at(-1).event.live_ask.reply_id, 'r');
  fixture('version ended');
  assert.deepEqual(failures, ['session ended']);
});

test('a bad frame cannot break subsequent playback or leak fields to subscribers', async t => {
  const events: unknown[] = [];
  const stop = rtc.tapEnvelopes(event => events.push(event));
  t.after(async () => { stop(); await rtc.close(); });
  await rtc.open('live', { chatId: 'chat' });
  const emit = (data: string) => channel.dispatchEvent(new MessageEvent('message', { data }));
  let open = 0;
  emit('{"type":"live-playout","reply_id":"active","at_sample":480,"sent_ms":20}');
  for (const data of ['{', 'null', '[]', '{"type":"live-state","state":false}',
    '{"type":"live-unknown","state":"reconnecting"}', '{"type":"live-playout","sent_ms":10}']) emit(data);
  emit('{"type":"live-interrupted","extra":false}');
  emit('{"type":"live-state","state":"ready","detail":42,"version":99}');
  assert.equal(sent.at(-1).reply_id, 'active');
  assert.deepEqual(events, [
    { type: 'live-playout', reply_id: 'active', at_sample: 480, sent_ms: 20 },
    { type: 'live-interrupted' },
    { type: 'live-state', state: 'ready' },
  ]);
});
