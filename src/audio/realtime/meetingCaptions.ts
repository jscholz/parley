// An independent dictation peer. No call state, mic acquisition, composer
// listeners, dispatch messages or chat routing identifiers.
import { apiUrl } from '../../apiBase.ts';
import * as mic from '../shared/capture.ts';
import * as capabilities from '../../speechCapabilities.ts';
import { readListFast } from '../../keyterms.ts';
import { postIce } from './realtime.ts';

export function streamCaptions(
  lifetime: AbortSignal,
  status: (message: string) => void,
  line: (text: string, final: boolean) => void,
): void {
  let pc: RTCPeerConnection | undefined;
  let clone: MediaStreamTrack | undefined;
  let peerId: string | undefined;
  let closed = false;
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
    clone?.stop();
    pc?.close();
    if (peerId) releasePeer(peerId);
  }
  function fail(): void {
    if (closed) return;
    status('Live transcript unavailable');
    close();
  }
  lifetime.addEventListener('abort', close, { once: true });

  async function connect(): Promise<void> {
    const caps = capabilities.get();
    if (!capabilities.supports(caps, 'live-stt') || mic.currentOwner() !== 'meeting') return fail();
    // Only the clone ever enters the peer or teardown path.
    clone = mic.getActiveStream()?.getAudioTracks()[0]?.clone();
    if (!clone) return fail();
    clone.onended = fail;
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.addTransceiver(clone, { direction: 'sendonly' });
    const channel = pc.createDataChannel('events', { ordered: true });
    channel.onopen = () => {
      clearTimeout(timeout);
      if (!closed) status('Live transcript');
    };
    channel.onerror = channel.onclose = fail;
    channel.onmessage = ({ data }) => {
      if (closed) return;
      let ev;
      try { ev = JSON.parse(data); } catch { return; }
      if (ev?.type === 'stt-down' || ev?.type === 'error') status('Live transcript unavailable');
      if (ev?.type === 'stt-up') status('Live transcript');
      if (ev?.type !== 'transcript' || ev.role !== 'user' || typeof ev.text !== 'string') return;
      status('Live transcript');
      line(ev.text && ev.speaker != null ? ev.speaker + ': ' + ev.text : ev.text, !!ev.is_final);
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
    const keyterms = capabilities.supports(caps, 'keyterms') ? await readListFast().catch(() => []) : [];
    if (closed) return;
    const res = await fetch(apiUrl('/api/rtc/offer'), {
      method: 'POST', headers, signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ type: 'offer', sdp: pc.localDescription?.sdp, mode: 'stream', captions_only: true, keyterms }),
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
