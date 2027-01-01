import { voiceType } from './voiceProtocol.ts';
import * as presence from './agentPresence.ts';
import { notifyMicPeak } from '../shared/micMeter.ts';
import { levelProbe } from '../shared/platform.ts';
import { getAgentLabel } from '../../config.ts';
import { endSpeech, receiveSpeech, tickSpeech } from '../../transcript/store.ts';
import * as conn from './realtime.ts';
import { delegationsOpen, handoverCue, newHandoverCueState, readyCue } from './handoverCues.ts';
import { playCallCue } from '../shared/feedback.ts';

const mic = levelProbe();
let stopPresence: (() => void) | undefined;
let bridge: 'connecting' | 'reconnecting' | 'failed' | null = null;
let playoutUntil = 0;
let asking = false;
let speaking = false;
let audible = false;
let chat = '';
let session = 0;
let cues = newHandoverCueState();

let transport = 'connecting';
export function connection(state: string): void {
  transport = state;
  if (state === 'requesting-mic') bridge = 'connecting';
  if (state === 'reconnecting') { asking = false; cues.open = 0; bridge = null; }
  paint(0);
}

export function ready(): boolean { return bridge === null; }

/** Hand-overs out on this call (started, not yet ended): the one count of them. */
export function handoversOpen(): number { return delegationsOpen(cues); }

function paint(level: number): void {
  const state = presence.resolvePresence('call', {
    connected: transport === 'connected' && bridge !== 'connecting',
    failed: transport === 'failed' || bridge === 'failed',
    reconnecting: transport === 'reconnecting' || (transport === 'connected' && bridge === 'reconnecting'),
    muted: conn.isLiveMuted(), working: asking,
    speaking: speaking || audible || Date.now() < playoutUntil,
  });
  presence.update('call', state, level);
  const status = conn.activeCallSave() === 'off' ? 'Off the record' : state === 'speaking' || state === 'working' ? getAgentLabel() + ' ' + state
    : state === 'muted' ? 'Mic muted' : state[0].toUpperCase() + state.slice(1);
  const title = document.getElementById('live-call-status');
  if (title && title.textContent !== status) title.textContent = status;
}

export function begin(): void {
  if (stopPresence != null) return;
  session++;
  cues = newHandoverCueState();
  chat = conn.callChat();
  stopPresence = presence.watchPresence(chat, conn.remoteStream, sample => {
    notifyMicPeak(conn.isLiveMuted() ? 0 : Math.min(1, mic(conn.getMicStream()) * 8));
    audible = sample.audible;
    speaking = sample.speaking;
    paint(sample.level);
  });
}

export function end(): void {
  if (stopPresence == null) return;
  stopPresence();
  stopPresence = undefined;
  mic(null);
  notifyMicPeak(0);
  endSpeech(chat);
  bridge = null;
  playoutUntil = 0;
  asking = speaking = audible = false;
  cues = newHandoverCueState();  // nothing of this call is out once it has ended
  chat = '';
}

export function onEvent(ev: conn.DataChannelEvent): void {
  if (conn.currentMode() !== 'live') return;
  // The ordered channel can open before the connected state callback.
  if (stopPresence == null && ev.type.startsWith('live-')) begin();
  // Playout markers cover the gap before audible samples or transcript text.
  if (ev.type === voiceType.playout) playoutUntil = Date.now() + 300;
  if (ev.type === voiceType.listening || ev.type === voiceType.interrupted) playoutUntil = 0;
  // The call is ready to listen: the ready tone, on the call's own output (once per call).
  const ready = readyCue(ev, cues, false);
  if (ready) playCallCue(ready, conn.callOutputContext());
  if (ev.type === voiceType.state) {
    // A new connection has no hand-over out yet (the bridge ends a call's own on hang-up).
    if (ev.state === 'connecting') { asking = false; cues.open = 0; }
    bridge = ev.state === 'ready' ? null
      : ev.state === 'connecting' || ev.state === 'reconnecting' ? ev.state : 'failed';
    paint(0);
  }
  if (ev.type === voiceType.transcript && ev.item_id && typeof ev.text === 'string'
      && (ev.role === 'assistant' || ev.role === 'user')) {
    const id = ev.item_id;
    const call = conn.callChat();
    if (call && conn.activeCallSave() !== 'off') receiveSpeech(call, 'live_dc_' + session + '_' + ev.role + '_' + id,
      id, ev as Parameters<typeof receiveSpeech>[3], Date.now(), audible);
  } else if (ev.type === voiceType.delegation) {
    // Asking while any hand-over is out: a steer restart's new hand-over starts before the old one ends.
    const cue = handoverCue(ev, cues, false);
    asking = delegationsOpen(cues) > 0;
    if (cue) playCallCue(cue, conn.callOutputContext());
  }
  else if (ev.type === voiceType.interrupted || (ev.type === voiceType.state && ev.state === 'reconnecting')) {
    if (ev.type === voiceType.state) { asking = false; cues.open = 0; }
    tickSpeech(conn.callChat(), Date.now(), false, true);
  }
}
