// Run unchanged on master too. Exercise boot's actual start functions without
// booting a chat or adding test exports to the application. Stub presentation,
// media hardware and transport only. Batch dictation takes the memo path.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import * as settings from '../src/settings.ts';
import * as capture from '../src/audio/shared/capture.ts';

const noop = () => {};
const platform = await import('../src/audio/shared/platform.ts');
mock.module('../src/audio/shared/platform.ts', { namedExports: {
  ...platform, getSharedAudioCtx: () => ({ state: 'running' }), getMicAnalyser: () => null,
} });
mock.module('../src/audio/shared/recorderBar.ts', { namedExports: {
  mount: () => ({ destroy: noop, attachAnalyser: noop }),
} });
const rtc = await import('../src/audio/realtime/realtime.ts');
const webrtcControls = await import('../src/audio/realtime/controls.ts');
const webrtcDictate = await import('../src/audio/realtime/dictate.ts');
const { BrowserSTTProvider } = await import('../src/audio/streaming/browserDictate.ts');
const { LocalFirstSTTProvider } = await import('../src/audio/realtime/localFirstDictation.ts');
// Live dictation as the web runs it since 2026-12-24: the local-first
// provider through the REAL shared capture owner; only Web Audio and the
// socket are faked (the socket never answers: recording must not care).
const localFirst = new LocalFirstSTTProvider({
  context: () => null,
  open: () => new Promise(() => {}),
  terms: () => [],
  capture: (async (_ctx: unknown, onAudio: (s: Float32Array, r: number) => void, signal?: AbortSignal) => {
    const stream = await capture.acquire('dictation', {}, signal);
    onAudio(new Float32Array(1024), 48000);
    return { stream, rate: 48000, engine: 'worklet', analyser: null, async flush() {}, close() { capture.release('dictation'); } };
  }) as never,
});
const turnbased = await import('../src/audio/turn-based/turnbased.ts');
const memo = await import('../src/audio/shared/memo.ts');

class Peer extends EventTarget {
  connectionState = 'new';
  addTransceiver() { return { sender: { replaceTrack: noop } }; }
  createDataChannel() { return new EventTarget(); }
  async createOffer() { return {}; }
  async setLocalDescription() {}
  async setRemoteDescription() {
    this.connectionState = 'connected';
    this.dispatchEvent(new Event('connectionstatechange'));
  }
  close() {}
}
let grants = 0;
let browserRunning = false;
const recognizers = new Set<SpeechRecognitionFake>();
class SpeechRecognitionFake {
  start() { recognizers.add(this); }
  abort() { recognizers.delete(this); }
  stop() { recognizers.delete(this); }
}
class Browser extends BrowserSTTProvider {
  async start() { await super.start(); browserRunning = true; }
  async stop() { await super.stop(); browserRunning = false; }
}
Object.assign(globalThis, {
  document: Object.assign(new EventTarget(), { getElementById: () => null }),
  window: Object.assign(new EventTarget(), { SpeechRecognition: SpeechRecognitionFake }),
  RTCPeerConnection: Peer, MediaRecorder: class { start() {} stop() {} },
  fetch: async () => Response.json({ peer_id: 'fake' }),
});
Object.assign(navigator, { onLine: true, mediaDevices: { async getUserMedia() {
  grants++;
  const track = { getSettings: () => ({}), stop: noop };
  return { getAudioTracks: () => [track], getTracks: () => [track] };
} } });
webrtcDictate.init(Object.assign(new EventTarget(), { value: '' }) as HTMLTextAreaElement);

const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
const starts = ['startMemo', 'startListen', 'startDictate', 'startCallStream'];
const bodies = starts.map(name => {
  const start = main.indexOf('  async function ' + name + '(');
  assert.ok(start >= 0, name);
  return main.slice(start, main.indexOf('\n  }', start) + 4);
}).join('\n');
let request = '';
function setup() {
  const env = {
    webrtcControls, webrtcDictate, turnbased, memo, refuseDuringMeeting: () => !!capture['meetingBlocks']?.(),
    settings: { get: () => ({ dictateRealtime: request !== 'batch', streamingEngine: request === 'browser' ? 'local' : 'server' }) },
    browserDictate: { pickStreamingProvider: () => request === 'browser' ? new Browser() : request === 'local' ? localFirst : rtc.defaultWebRTCSTTProvider },
    callStyle: { resolveCall: () => ({ mode: request }) },
    switchCtl: { viewedId: () => 'chat' }, dictationBinding: { captureOrigin: noop },
    composer: { createAnchor: noop, releaseAnchor: noop }, composerSend: {}, player: {}, btnMic: null,
    primeAudio: noop, primeFeedback: noop, audioSession: { prepareForCapture: noop },
    enterComposerBarMount: noop, showLiveRow: noop, dismissLiveRow: noop,
    dismissDictationStatusRow: noop, updateSendButtonState: noop, exitMemoMode: noop,
    cancelReplyTts: noop, evaluateWakeLock: noop, log: noop, diag: noop, status: { setStatus: noop },
  };
  const boot = new Function(...Object.keys(env), `
    let memoActive = false, listenActive = false, dictateActive = false, batchDictateOrigin, liveAnchor = null, liveRow = null, liveSettling = false;
    webrtcDictate.setStateListener(active => dictateActive = active);
    ${stripTypeScriptTypes(bodies)}
    return { memo: startMemo, batch: startDictate, listen: startListen, localListen: startListen, browser: startDictate, dictation: startDictate, local: startDictate,
      live: startCallStream, talk: startCallStream, stream: startCallStream };
  `);
  return boot(...Object.values(env));
}

// Rows are holders, columns are requests. '=' keeps the same stream, including
// refused starts. '+' adds independent Web Speech. '>' starts a new capture.
const modes = ['memo', 'listen', 'browser', 'dictation', 'live', 'talk', 'stream', 'batch', 'localListen', 'local'];
const matrix = [
  '==========', // memo
  '==+=======', // Listen (sendword detection stays part of Listen)
  '>>==>>>=>=', // browser dictation
  '>>==>>>=>=', // WebRTC dictation
  '>>+>===>>>', // live (2026-12-25: live dictation ends the call, as WebRTC dictation did)
  '>>+>===>>>', // talk
  '>>+>===>>>', // stream
  '==========', // batch dictation
  '==+=======', // Listen with local recognition and a shared sendword feed
  '>>==>>>=>=', // local-first live dictation (the web's since 2026-12-24)
];
function primaryMode(mode: string) {
  return mode === 'batch' ? 'memo' : mode === 'localListen' ? 'listen' : mode;
}
function select(mode: string) {
  request = mode;
  settings.get().streamingEngine = mode === 'localListen' || mode === 'browser' ? 'local' : 'server';
}
function state() {
  const owner = capture.currentOwner();
  const dictating = webrtcDictate.isActive() && !browserRunning;
  const primary = owner === 'dictation' ? 'local' : owner !== 'webrtc' ? owner : dictating ? 'dictation' : rtc.currentMode();
  // Either Listen engine runs one recognizer, including sendword detection.
  assert.equal(recognizers.size, Number(owner === 'listen') + Number(browserRunning));
  return [primary, browserRunning ? 'browser' : null].filter(Boolean).join('+');
}

for (const [i, holder] of modes.entries()) for (const [j, next] of modes.entries()) {
  test(holder + ' → ' + next, async () => {
    const start = setup();
    try {
      select(holder);
      await start[holder]();
      const initial = primaryMode(holder);
      assert.equal(state(), initial);
      const before = grants;
      select(next);
      await start[next]();
      await new Promise(resolve => setImmediate(resolve));
      const action = matrix[i][j];
      assert.equal(state(), action === '=' ? initial : action === '+' ? initial + '+browser' : primaryMode(next));
      assert.equal(grants - before, Number(action === '>'));
    } finally {
      await webrtcDictate.stop();
      await rtc.close();
      turnbased.stop();
      if (capture.currentOwner() === 'memo') memo.cancel();
    }
  });
}
