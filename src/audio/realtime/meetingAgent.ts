// One voice peer per invitation, independent of the call bar and composer.
import { levelProbe } from './liveVoice.ts';
import { endSpeech, receiveSpeech, tickSpeech } from '../../transcript/store.ts';
import { apiUrl } from '../../apiBase.ts';
import * as mic from '../shared/capture.ts';
import { postIce } from './realtime.ts';

export interface MeetingAgent {
  chat: string;
  name: string;
  button: HTMLButtonElement;
  onChannel: (channel?: RTCDataChannel) => void;
  refresh: () => void;
  unavailable: () => void;
}

export function joinMeeting(
  lifetime: AbortSignal,
  captureId: string,
  agent: MeetingAgent,
): void {
  let pc: RTCPeerConnection | undefined;
  let clone: MediaStreamTrack | undefined;
  let peerId: string | undefined;
  let closed = false;
  let audio: HTMLAudioElement | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let held: ReturnType<typeof setTimeout> | undefined;
  const probe = levelProbe();
  let audible = false;
  const timeout = setTimeout(fail, 15_000);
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
    clone?.stop();
    pc?.close();
    if (peerId) releasePeer(peerId);
  }
  function fail(): void {
    if (closed) return;
    close();
    agent.unavailable();
  }
  lifetime.addEventListener('abort', close, { once: true });

  async function connect(): Promise<void> {
    if (mic.currentOwner() !== 'meeting') return fail();
    // Only the clone ever enters the peer or teardown path.
    clone = mic.getActiveStream()?.getAudioTracks()[0]?.clone();
    if (!clone) return fail();
    clone.onended = fail;
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.addTransceiver(clone, { direction: 'sendrecv' });
    const channel = pc.createDataChannel('events', { ordered: true });
    const { chat, button } = agent;
    audio = new Audio();
    audio.muted = button.getAttribute('aria-pressed') === 'true';
    pc.ontrack = ({ track }) => {
      if (closed || !audio) return;
      audio.srcObject = new MediaStream([track]);
      void audio.play().catch(fail);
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
      button.classList.toggle('speaking', !audio.muted && (audible || speaking));
    }, 80);
    channel.onopen = () => {
      if (closed) return;
      agent.onChannel(channel);
      if (audio?.muted) channel.send(JSON.stringify({ type: 'meeting-mute', muted: true }));
      clearTimeout(timeout);
    };
    channel.onerror = channel.onclose = fail;
    channel.onmessage = ({ data }) => {
      if (closed) return;
      let ev;
      try { ev = JSON.parse(data); } catch { return; }
      if (ev?.type === 'live-state' && ['failed', 'ended'].includes(ev.state)) return fail();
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
        const item = peerId + ':' + ev.item_id;
        receiveSpeech(agent.chat, 'live_dc_' + item, item, ev, Date.now(), audible);
      }
    };
    pc.onconnectionstatechange = () => {
      if (['failed', 'closed', 'disconnected'].includes(pc!.connectionState)) fail();
    };
    pc.onicecandidate = ({ candidate }) => {
      if (!candidate || closed) return;
      if (peerId) void postIce(peerId, candidate);
      else pending.push(candidate);
    };
    await pc.setLocalDescription(await pc.createOffer());
    if (closed) return;
    const res = await fetch(apiUrl('/api/rtc/offer'), {
      method: 'POST', headers, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ type: 'offer', capture_id: captureId,
        sdp: pc.localDescription?.sdp, mode: 'live', meeting: agent.name,
        chat_id: agent.chat, liveCallSave: 'off' }),
    });
    if (!res.ok) return fail();
    const answer = await res.json();
    if (closed) return releasePeer(answer.peer_id);
    peerId = answer.peer_id;
    await pc.setRemoteDescription({ type: answer.type, sdp: answer.sdp });
    if (!closed) for (const c of pending.splice(0)) void postIce(answer.peer_id, c);
  }
  void connect().catch(fail);
}
