import * as presence from './agentPresence.ts';
import { notifyMicPeak } from '../shared/micMeter.ts';
import { getSharedAudioCtx } from '../shared/platform.ts';
import { getAgentLabel } from '../../config.ts';
import { endSpeech, receiveSpeech, tickSpeech } from '../../transcript/store.ts';
import * as conn from './realtime.ts';

// Observe the existing tracks without routing microphone audio to speakers
// or changing WebRTC's playback / echo cancellation graph.
export function levelProbe() {
  let source: MediaStreamAudioSourceNode | undefined;
  let analyser: AnalyserNode | undefined;
  const samples = new Float32Array(2048);
  return (stream: MediaStream | null): number => {
    const ctx = stream && getSharedAudioCtx();
    if (source && (source.mediaStream !== stream || source.context !== ctx)) {
      source.disconnect();
      source = analyser = undefined;
    }
    if (!stream || !ctx || ctx.state !== 'running') return 0;
    if (!source) {
      try {
        source = ctx.createMediaStreamSource(stream);
        analyser = ctx.createAnalyser();
        analyser.fftSize = samples.length;
        source.connect(analyser);
      } catch { return 0; }
    }
    if (!analyser) return 0;
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.sqrt(sum / samples.length);
  };
}

const mic = levelProbe();
const remote = levelProbe();
let timer: ReturnType<typeof setInterval> | undefined;
let bridge: 'connecting' | 'reconnecting' | 'failed' | null = null;
let playoutUntil = 0;
let asking = false;
let speaking = false;
let audible = false;
let chat = '';
let session = 0;

let transport = 'connecting';
export function connection(state: string): void {
  transport = state;
  if (state === 'reconnecting') { asking = false; bridge = null; }
  paint(0);
}

function paint(level: number): void {
  const state = transport === 'reconnecting' ? 'reconnecting'
    : transport !== 'connected' ? 'connecting'
    : bridge ?? (asking ? 'working' : speaking || audible || Date.now() < playoutUntil ? 'speaking'
      : conn.isLiveMuted() ? 'muted' : 'listening');
  presence.update('call', state, level);
  const status = conn.activeCallSave() === 'off' ? 'Off the record' : state === 'speaking' || state === 'working' ? getAgentLabel() + ' ' + state
    : state === 'muted' ? 'Mic muted' : state[0].toUpperCase() + state.slice(1);
  const title = document.getElementById('live-call-status');
  if (title && title.textContent !== status) title.textContent = status;
}

function refresh(): void {
  notifyMicPeak(conn.isLiveMuted() ? 0 : Math.min(1, mic(conn.getMicStream()) * 8));
  const level = remote(conn.remoteStream());
  audible = level > 0.006;
  speaking = tickSpeech(chat, Date.now(), audible);
  paint(level);
}

export function begin(): void {
  if (timer != null) return;
  session++;
  chat = conn.callChat();
  timer = setInterval(refresh, 80);
}

export function end(): void {
  if (timer == null) return;
  clearInterval(timer);
  timer = undefined;
  mic(null);
  remote(null);
  notifyMicPeak(0);
  endSpeech(chat);
  bridge = null;
  playoutUntil = 0;
  asking = speaking = audible = false;
  chat = '';
}

export function onEvent(ev: conn.DataChannelEvent): void {
  if (conn.currentMode() !== 'live') return;
  // The ordered channel can open before the connected state callback.
  if (timer == null && ev.type.startsWith('live-')) begin();
  // Playout markers cover the gap before audible samples or transcript text.
  if (ev.type === 'live-playout') playoutUntil = Date.now() + 300;
  if (ev.type === 'listening' || ev.type === 'live-interrupted') playoutUntil = 0;
  if (ev.type === 'listening') bridge = null;
  if (ev.type === 'live-state') {
    bridge = ev.state === 'ready' ? null
      : ev.state === 'connecting' || ev.state === 'reconnecting' ? ev.state : 'failed';
    paint(0);
  }
  if (ev.type === 'live-transcript' && ev.item_id && typeof ev.text === 'string'
      && (ev.role === 'assistant' || ev.role === 'user')) {
    const id = ev.item_id;
    const call = conn.callChat();
    if (call && conn.activeCallSave() !== 'off') receiveSpeech(call, 'live_dc_' + session + '_' + ev.role + '_' + id,
      id, ev, Date.now(), audible);
  } else if (ev.type === 'live-delegation') asking = ev.state === 'started';
  else if (ev.type === 'live-interrupted' || (ev.type === 'live-state' && ev.state === 'reconnecting')) {
    if (ev.type === 'live-state') asking = false;
    tickSpeech(conn.callChat(), Date.now(), false, true);
  }
}
