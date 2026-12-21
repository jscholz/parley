// One peer per meeting, independent of the call bar and composer.
import type { MeetingWriter } from '../../capture/meetingTranscript.ts';
import { levelProbe } from './liveVoice.ts';
import { endSpeech, receiveSpeech, tickSpeech } from '../../transcript/store.ts';
import { apiUrl } from '../../apiBase.ts';
import * as mic from '../shared/capture.ts';
import * as capabilities from '../../speechCapabilities.ts';
import { readListFast } from '../../keyterms.ts';
import { postIce } from './realtime.ts';

export interface MeetingAgent {
  chat: string;
  name: string;
  button: HTMLButtonElement;
  onChannel: (channel?: RTCDataChannel) => void;
  refresh: () => void;
  unavailable: () => void;
}

export function streamCaptions(
  lifetime: AbortSignal,
  status: (message: string) => void,
  writer: MeetingWriter | undefined,
  agent?: MeetingAgent,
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
    if (agent) {
      agent.onChannel(undefined);
      agent.button.onclick = null;
      agent.button.classList.remove('speaking', 'held');
      endSpeech(agent.chat);
      probe(null);
    }
    if (audio) { audio.pause(); audio.srcObject = null; }
    clone?.stop();
    pc?.close();
    if (peerId) releasePeer(peerId);
  }
  function fail(): void {
    if (closed) return;
    close();
    if (agent) agent.unavailable();
    else status('Live transcript unavailable');
  }
  lifetime.addEventListener('abort', close, { once: true });

  async function connect(): Promise<void> {
    const caps = capabilities.get();
    if ((!agent && !capabilities.supports(caps, 'live-stt')) || mic.currentOwner() !== 'meeting') return fail();
    // Only the clone ever enters the peer or teardown path.
    clone = mic.getActiveStream()?.getAudioTracks()[0]?.clone();
    if (!clone) return fail();
    clone.onended = fail;
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.addTransceiver(clone, { direction: agent ? 'sendrecv' : 'sendonly' });
    const channel = pc.createDataChannel('events', { ordered: true });
    if (agent) {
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
    }
    channel.onopen = () => {
      if (closed) return;
      agent?.onChannel(channel);
      if (audio?.muted) channel.send(JSON.stringify({ type: 'meeting-mute', muted: true }));
      clearTimeout(timeout);
      status('Live transcript');
    };
    channel.onerror = channel.onclose = fail;
    channel.onmessage = ({ data }) => {
      if (closed) return;
      let ev;
      try { ev = JSON.parse(data); } catch { return; }
      if (ev?.type === 'meeting-correction') return writer?.correct(ev.first, ev.stop, ev.text);
      if (agent) {
        if (ev?.type === 'live-state' && ['failed', 'ended'].includes(ev.state)) return fail();
        if (ev?.type === 'live-state' && ev.state === 'ready') status('Live transcript');
        if (ev?.type === 'live-state' && ev.state === 'reconnecting') {
          status('Reconnecting to the voice…');
          tickSpeech(agent.chat, Date.now(), false, true);
        }
        if (ev?.type === 'live-interrupted') tickSpeech(agent.chat, Date.now(), false, true);
        if (ev?.type === 'live-reply-held') {
          agent.button.classList.add('held');
          clearTimeout(held);
          held = setTimeout(() => agent.button.classList.remove('held'), 1100);
        }
        if (ev?.type !== 'live-transcript' || typeof ev.text !== 'string') return;
        if (ev.role === 'user') writer?.line(ev.text, !!ev.is_final);
        if (ev.role === 'assistant' && ev.item_id && peerId) {
          const item = peerId + ':' + ev.item_id;
          receiveSpeech(agent.chat, 'live_dc_' + item, item, ev, Date.now(), audible);
        }
        return;
      }
      if (ev?.type === 'stt-down' || ev?.type === 'error') status('Live transcript unavailable');
      if (ev?.type === 'stt-up') status('Live transcript');
      if (ev?.type !== 'transcript' || ev.role !== 'user' || typeof ev.text !== 'string') return;
      status('Live transcript');
      writer?.line(ev.text && ev.speaker != null ? ev.speaker + ': ' + ev.text : ev.text, !!ev.is_final);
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
    const keyterms = !agent && capabilities.supports(caps, 'keyterms') ? await readListFast().catch(() => []) : [];
    if (closed) return;
    const res = await fetch(apiUrl('/api/rtc/offer'), {
      method: 'POST', headers, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ type: 'offer', meeting_pass: !!writer, sdp: pc.localDescription?.sdp, ...(agent
        ? { mode: 'live', meeting: agent.name, chat_id: agent.chat, liveCallSave: 'off' }
        : { mode: 'stream', captions_only: true, keyterms }) }),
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
