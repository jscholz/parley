import { getSharedAudioCtx } from '../shared/platform.ts';
import { agentRoleLabel } from '../../config.ts';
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
let reconnecting = false;
let asking = false;
let speaking = false;
let audible = false;
let chat = '';
let session = 0;

export function callStatus(): string {
  if (reconnecting) return 'Reconnecting to the agent…';
  return asking ? 'Asking the ' + agentRoleLabel().toLowerCase() : speaking ? agentRoleLabel() + ' speaking' : 'Listening';
}

function refresh(): void {
  const meter = document.querySelector<HTMLMeterElement>('#live-mic-level');
  if (meter) meter.value = Math.min(1, mic(conn.getMicStream()) * 8);
  audible = remote(conn.remoteStream()) > 0.006;
  speaking = tickSpeech(chat, Date.now(), audible);
  const title = document.getElementById('call-pill-title');
  if (title && title.textContent !== callStatus()) title.textContent = callStatus();
}

export function begin(): void {
  if (timer != null) return;
  session++;
  chat = conn.callChat();
  const meter = document.querySelector('#live-mic-level');
  meter?.removeAttribute('hidden');
  timer = setInterval(refresh, 80);
}

export function end(): void {
  if (timer == null) return;
  clearInterval(timer);
  timer = undefined;
  mic(null);
  remote(null);
  document.querySelector('#live-mic-level')?.setAttribute('hidden', '');
  endSpeech(chat);
  reconnecting = false;
  asking = speaking = audible = false;
  chat = '';
}

export function onEvent(ev: conn.DataChannelEvent): void {
  if (conn.currentMode() !== 'live') return;
  // The ordered channel can open before the connected state callback.
  if (timer == null && ev.type.startsWith('live-')) begin();
  if (ev.type === 'live-state' && (ev.state === 'ready' || ev.state === 'reconnecting')) {
    reconnecting = ev.state === 'reconnecting';
  }
  if (ev.type === 'live-transcript' && ev.item_id && typeof ev.text === 'string'
      && (ev.role === 'assistant' || ev.role === 'user')) {
    const id = ev.item_id;
    const call = conn.callChat();
    if (call) receiveSpeech(call, 'live_dc_' + session + '_' + ev.role + '_' + id,
      conn.storedItem(id), ev, Date.now(), audible);
  } else if (ev.type === 'live-delegation') asking = ev.state === 'started';
  else if (ev.type === 'live-interrupted' || (ev.type === 'live-state' && ev.state === 'reconnecting')) {
    if (ev.type === 'live-state') asking = false;
    tickSpeech(conn.callChat(), Date.now(), false, true);
  }
}
