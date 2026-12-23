import * as presence from './agentPresence.ts';
// One voice peer per invitation, independent of the call bar and composer.
import { watchPlayback } from './playback.ts';
import { levelProbe } from './liveVoice.ts';
import { endSpeech, receiveSpeech, tickSpeech } from '../../transcript/store.ts';
import { apiUrl } from '../../apiBase.ts';
import * as mic from '../shared/capture.ts';
import { postIce, liveProfile, watchProfile } from './realtime.ts';

export interface MeetingAgent {
  shareMic: boolean;
  chat: string;
  startedAt: number;
  name: string;
  button: HTMLButtonElement;
  onChannel: (channel?: RTCDataChannel) => void;
  refresh: () => void;
  status: (text: string) => void;
  unavailable: (reason: string) => void;
}

export function joinMeeting(
  lifetime: AbortSignal,
  captureId: string,
  agent: MeetingAgent,
): void {
  let pc: RTCPeerConnection | undefined;
  let input: MediaStreamTrack | undefined;
  let peerId: string | undefined;
  let closed = false;
  let audio: HTMLAudioElement | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let held: ReturnType<typeof setTimeout> | undefined;
  const probe = levelProbe();
  let audible = false;
  let ready = false;
  let asking = false;
  let recovering = false;
  let playoutUntil = 0;
  const timeout = setTimeout(() => fail("connection timed out"), 15_000);
  const pending: RTCIceCandidate[] = [];
  const headers = { 'Content-Type': 'application/json' };

  function releasePeer(id: string): void {
    void fetch(apiUrl('/api/rtc/close'), {
      method: 'POST', headers, body: JSON.stringify({ peer_id: id }),
    }).catch(() => {});
  }
  function close(): void {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    clearInterval(timer);
    clearTimeout(held);
    agent.onChannel(undefined);
    agent.button.onclick = null;
    agent.button.classList.remove('speaking', 'held');
    endSpeech(agent.chat);
    probe(null);
    if (audio) { audio.pause(); audio.srcObject = null; }
    input?.stop();
    pc?.close();
    if (peerId) releasePeer(peerId);
  }
  function fail(reason = "microphone unavailable"): void {
    if (closed) return;
    presence.update('meeting', 'failed');
    close();
    agent.unavailable(reason);
  }
  lifetime.addEventListener('abort', close, { once: true });

  async function connect(): Promise<void> {
    if (mic.currentOwner() !== 'meeting') return fail();
    const raw = mic.getActiveStream()?.getAudioTracks()[0];
    if (!raw) return fail();
    input = agent.shareMic ? raw.clone() : (await navigator.mediaDevices.getUserMedia({ audio: {
      echoCancellation: true, noiseSuppression: false, autoGainControl: false,
    } })).getAudioTracks()[0];
    if (closed) return input.stop();
    if (mic.currentOwner() !== 'meeting' || raw.readyState !== 'live') return fail();
    const echo = input.getSettings().echoCancellation;
    const echoCancelled = echo === true || (agent.shareMic && (echo === 'remote-only' || echo === 'all'));
    if (!echoCancelled) console.info('[meeting] microphone is raw');
    input.onended = () => fail('microphone disconnected');
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.addTransceiver(input, { direction: 'sendrecv' });
    const channel = pc.createDataChannel('events', { ordered: true });
    watchProfile(channel);
    const { chat, button } = agent;
    audio = new Audio();
    watchPlayback(pc, channel, () => audio);
    audio.muted = button.getAttribute('aria-pressed') === 'true';
    pc.ontrack = ({ track }) => {
      if (closed || !audio) return;
      audio.srcObject = new MediaStream([track]);
      void audio.play().catch(() => fail('playback blocked'));
    };
    button.onclick = () => {
      if (!audio) return;
      audio.muted = !audio.muted;
      button.setAttribute('aria-pressed', String(audio.muted));
      agent.refresh();
      if (audio.muted) tickSpeech(chat, Date.now(), false, true);
      if (channel.readyState === 'open') channel.send(JSON.stringify({ type: 'meeting-mute', muted: audio.muted }));
    };
    timer = setInterval(() => {
      if (!audio) return;
      const level = audio.muted ? 0 : probe(audio.srcObject as MediaStream | null);
      audible = level > 0.006;
      const speaking = tickSpeech(chat, Date.now(), audible);
      presence.update('meeting', !ready ? 'connecting' : recovering || pc?.connectionState === 'disconnected'
        ? 'reconnecting' : audio.muted ? 'muted' : asking ? 'working'
        : audible || speaking || Date.now() < playoutUntil ? 'speaking' : 'listening', level);
      button.classList.toggle('speaking', !audio.muted && (audible || speaking));
    }, 80);
    channel.onopen = () => {
      if (closed) return;
      ready = true;
      agent.onChannel(channel);
      agent.status('Live transcript');
      if (audio?.muted) channel.send(JSON.stringify({ type: 'meeting-mute', muted: true }));
      clearTimeout(timeout);
    };
    channel.onerror = channel.onclose = () => fail('connection closed');
    channel.onmessage = ({ data }) => {
      if (closed) return;
      let ev;
      try { ev = JSON.parse(data); } catch { return; }
      if (ev?.type === 'live-playout') playoutUntil = Date.now() + 300;
      if (ev?.type === 'live-interrupted' || ev?.type === 'listening') playoutUntil = 0;
      if (ev?.type === 'live-delegation') asking = ev.state === 'started';
      if (ev?.type === 'live-state') recovering = ev.state === 'reconnecting';
      if (ev?.type === 'live-state' && ['failed', 'ended'].includes(ev.state)) return fail(typeof ev.detail === 'string' && ev.detail.trim() ? ev.detail.slice(0, 100) : 'session ended');
      if (ev?.type === 'live-state') agent.status(ev.state === 'reconnecting' ? agent.name + ' reconnecting…' : 'Live transcript');
      if (ev?.type === 'live-state' && ev.state === 'reconnecting') {
        asking = false;
        tickSpeech(agent.chat, Date.now(), false, true);
      }
      if (ev?.type === 'live-interrupted') tickSpeech(agent.chat, Date.now(), false, true);
      if (ev?.type === 'live-reply-held') {
        agent.button.classList.add('held');
        clearTimeout(held);
        held = setTimeout(() => agent.button.classList.remove('held'), 1100);
      }
      if (ev?.type !== 'live-transcript' || typeof ev.text !== 'string') return;
      if (ev.role === 'assistant' && ev.item_id && peerId) {
        const item = peerId + ':' + ev.item_id;
        receiveSpeech(agent.chat, 'live_dc_' + item, item, ev, Date.now(), audible);
      }
    };
    pc.onconnectionstatechange = () => {
      if (closed) return;
      const state = pc!.connectionState;
      if (state === 'disconnected') agent.status(agent.name + ' reconnecting…');
      if (state === 'connected' && channel.readyState === 'open') agent.status('Live transcript');
      if (['failed', 'closed'].includes(state)) fail('connection lost');
    };
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate || closed) return;
      if (peerId) void postIce(peerId, candidate);
      else pending.push(candidate);
    };
    await pc.setLocalDescription(await pc.createOffer());
    if (closed) return;
    const profile = liveProfile();
    const res = await fetch(apiUrl('/api/rtc/offer'), {
      method: 'POST', headers, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ type: 'offer', capture_id: captureId, recorder_ms: Math.max(0, Date.now() - agent.startedAt),
        sdp: pc.localDescription?.sdp, mode: 'live', meeting: profile.agentLabel || 'Agent', echoCancelled, ...profile,
        chat_id: agent.chat, liveCallSave: 'off' }),
    });
    if (!res.ok) return fail(`voice server ${res.status}`);
    const answer = await res.json();
    if (closed) return releasePeer(answer.peer_id);
    peerId = answer.peer_id;
    await pc.setRemoteDescription({ type: answer.type, sdp: answer.sdp });
    if (!closed) for (const c of pending.splice(0)) void postIce(answer.peer_id, c);
  }
  void connect().catch(() => fail('connection failed'));
}
