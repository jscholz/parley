// One voice peer per invitation, independent of the call bar and composer.
import { levelProbe } from './liveVoice.ts';
import { endSpeech, receiveSpeech, tickSpeech } from '../../transcript/store.ts';
import { apiUrl } from '../../apiBase.ts';
import * as mic from '../shared/capture.ts';
import { postIce, liveProfile, watchProfile } from './realtime.ts';

export interface MeetingAgent {
  chat: string;
  name: string;
  button: HTMLButtonElement;
  onChannel: (channel?: RTCDataChannel) => void;
  refresh: () => void;
  status: (text: string) => void;
  unavailable: (reason: string) => void;
}

// Chromium can share a processed source with the recorder even when
// requested settings differ. Require AEC, verify it, and only try aliases
// the browser identifies as belonging to this same physical device.
async function agentInput(raw: MediaStreamTrack, signal: AbortSignal) {
  const { deviceId, groupId } = raw.getSettings();
  const devices = groupId ? await navigator.mediaDevices.enumerateDevices().catch(() => []) : [];
  const ids = new Set([deviceId, ...devices.filter(d => d.kind === 'audioinput'
    && d.groupId === groupId).map(d => d.deviceId)]);
  for (const id of ids) {
    if (!id || signal.aborted) continue;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: {
        deviceId: { exact: id }, echoCancellation: { exact: true }, noiseSuppression: true,
      } });
      const track = stream.getAudioTracks()[0];
      if (track === raw) break;
      if (track?.getSettings().echoCancellation === true) return { track, gate: false };
      track?.stop();
    } catch { /* conflicting capture constraints or device busy */ }
  }
  return { track: raw.clone(), gate: true };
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
    close();
    agent.unavailable(reason);
  }
  lifetime.addEventListener('abort', close, { once: true });

  async function connect(): Promise<void> {
    if (mic.currentOwner() !== 'meeting') return fail();
    const raw = mic.getActiveStream()?.getAudioTracks()[0];
    if (!raw) return fail();
    const { track, gate } = await agentInput(raw, lifetime);
    input = track;
    if (closed) return track.stop();
    if (mic.currentOwner() !== 'meeting' || raw.readyState !== 'live') return fail();
    let silentUntil = 0;
    let lastTranscript = 0;
    input.onended = () => fail('microphone disconnected');
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.addTransceiver(input, { direction: 'sendrecv' });
    const channel = pc.createDataChannel('events', { ordered: true });
    watchProfile(channel);
    const { chat, button } = agent;
    audio = new Audio();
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
      audible = !audio.muted && probe(audio.srcObject as MediaStream | null) > 0.006;
      const speaking = tickSpeech(chat, Date.now(), audible);
      if (gate) {
        // Half duplex only on devices that cannot supply independent AEC.
        // Allow for room reflections and short pauses between words.
        if (audible || (speaking && Date.now() - lastTranscript < 10000)) silentUntil = Date.now() + 320;
        track.enabled = audio.muted || Date.now() >= silentUntil;
      }
      button.classList.toggle('speaking', !audio.muted && (audible || speaking));
    }, 80);
    channel.onopen = () => {
      if (closed) return;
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
      if (ev?.type === 'live-state' && ['failed', 'ended'].includes(ev.state)) return fail(typeof ev.detail === 'string' && ev.detail.trim() ? ev.detail.slice(0, 100) : 'session ended');
      if (ev?.type === 'live-state') agent.status(ev.state === 'reconnecting' ? agent.name + ' reconnecting…' : 'Live transcript');
      if (ev?.type === 'live-state' && ev.state === 'reconnecting') {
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
        if (gate && !audio?.muted && ev.text.trim()) {
          lastTranscript = Date.now();
          silentUntil = lastTranscript + 950;
          track.enabled = false;
        }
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
      body: JSON.stringify({ type: 'offer', capture_id: captureId,
        sdp: pc.localDescription?.sdp, mode: 'live', meeting: profile.agentLabel, ...profile,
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
