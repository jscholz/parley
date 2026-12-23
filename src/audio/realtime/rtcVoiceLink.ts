import { receiveAnswer, voiceMessage } from './voiceProtocol.ts';
import { log, diag } from '../../util/log.ts';
import { apiUrl } from '../../apiBase.ts';
import * as audioPlatform from '../shared/platform.ts';
import * as settings from '../../settings.ts';
import { watchPlayback } from './playback.ts';

type LinkOptions = (
  | { kind: 'call'; input?: never }
  | { kind: 'meeting'; offerTimeoutMs: number; input: MediaStreamTrack; release(): void }
) & {
  live: boolean;
  muted?: boolean;
  blocked?: () => void;
  bindPlayback?: (element: HTMLAudioElement | null, gain: GainNode | null) => void;
  mark?: (label: string) => void;
  state: (state: RTCPeerConnectionState) => void;
};

export type RtcVoiceLink = ReturnType<typeof createRtcVoiceLink>;

// One peer per attempt. Recovery policy stays with the caller.
export function createRtcVoiceLink(options: LinkOptions) {
  const call = options.kind === 'call';
  const offerRequest = new AbortController();
  let closed = false;
  let peerId: string | null = null;
  const pending: RTCIceCandidate[] = [];
  const pc = new RTCPeerConnection({ iceServers: [] });
  const transceiver = pc.addTransceiver(call ? 'audio' : options.input, { direction: 'sendrecv' });
  const channel = pc.createDataChannel('events', { ordered: true });
  let gain: GainNode | null = null;
  // Calls route through Web Audio on iOS for AEC and barge ducking.
  // Meetings use a detached, independently mutable audio element.
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  const isIOS = /iPad|iPhone|iPod/.test(ua) ||
    (/Macintosh/.test(ua) && (navigator as any).maxTouchPoints > 1);

  let remoteAudio = call ? null : new Audio();
  if (remoteAudio) remoteAudio.muted = !!options.muted;
  let remoteSourceNode: MediaStreamAudioSourceNode | null = null;
  pc.addEventListener('track', (ev: RTCTrackEvent) => {
    if (closed) return;
    log('[webrtc] ontrack kind=', ev.track.kind);
    if (ev.track.kind !== 'audio') return;
    // Bump the receiver's playout-delay hint above the browser default
    // (~50ms "interactive"). On cellular / weak wifi the default buffer
    // is too thin to absorb jitter and the user hears chunks drop. 300ms
    // is roughly where WhatsApp-class voice calls sit — perceptually
    // still real-time, with enough headroom to ride through ~250ms
    // network burps. A too-small buffer is the smoking gun for call
    // dropouts on cellular networks. Hint is best-effort —
    // browsers may not honor it exactly, but Chromium + WebKit both
    // respect it within the 0-3s range. Set via `(ev.receiver as any)`
    // because the typed DOM lib lags the actual implementation.
    try {
      const receiver = ev.receiver as any;
      if (call && receiver && typeof receiver === 'object') receiver.playoutDelayHint = 0.3;
    } catch (e: any) {
      diag('[webrtc] playoutDelayHint set failed:', e?.message);
    }
    const stream = call && ev.streams && ev.streams[0]
      ? ev.streams[0]
      : (() => { const ms = new MediaStream(); ms.addTrack(ev.track); return ms; })();

    // Desktop Chromium needs element playback for speaker output.
    let webAudioOk = false;
    if (isIOS && call) {
      try {
        const ctx = audioPlatform.getSharedAudioCtx();
        if (ctx && ctx.state === 'running') {
          // Detach any prior source from a previous track flip.
          try { remoteSourceNode?.disconnect(); } catch { /* ignore */ }
          try { gain?.disconnect(); } catch { /* ignore */ }
          remoteSourceNode = ctx.createMediaStreamSource(stream);
          // source → gain → destination. The gain node exists solely so
          // a barge can silence the agent mid-sentence (see the
          // call controller); it sits at unity
          // otherwise and does not change the AEC reference path, which
          // is still ctx.destination.
          let gainNode: GainNode | null = null;
          try {
            gainNode = ctx.createGain();
            gainNode.gain.value = 1;
            remoteSourceNode.connect(gainNode);
            gainNode.connect(ctx.destination);
          } catch (e: any) {
            // Never let the duck cost us playback — fall back to the
            // direct connection and simply have no client-side mute.
            diag('[webrtc] remote gain node unavailable, connecting direct:', e?.message);
            gainNode = null;
            remoteSourceNode.connect(ctx.destination);
          }
          gain = gainNode;
          options.bindPlayback?.(null, gainNode);
          webAudioOk = true;
          log('[webrtc] remote audio routed via Web Audio destination (iOS AEC reference path)'
            + (gainNode ? ' with barge-duck gain' : ' — NO duck gain'));
        } else {
          diag('[webrtc] shared audioCtx unavailable or not running, falling back to <audio>',
            'state=' + (ctx?.state ?? 'null'));
        }
      } catch (e: any) {
        diag('[webrtc] Web Audio routing failed, falling back to <audio>:', e?.message);
      }
    }

    if (!webAudioOk) {
      if (!remoteAudio) {
        remoteAudio = document.createElement('audio');
        remoteAudio.autoplay = true;
        remoteAudio.setAttribute('playsinline', '');
        (remoteAudio as any).playsInline = true;
        remoteAudio.style.position = 'absolute';
        remoteAudio.style.left = '-9999px';
        remoteAudio.style.width = '1px';
        remoteAudio.style.height = '1px';
        document.body.appendChild(remoteAudio);
      }
      remoteAudio.srcObject = stream;
      remoteAudio.play().catch(e => {
        if (options.blocked) options.blocked();
        else diag('[webrtc] remoteAudio.play err', e?.message);
      });
      options.bindPlayback?.(remoteAudio, null);
    }
  });

  const profile = options.live ? watchProfile(channel) : null;
  if (options.live) {
    watchPlayback(pc, channel, () => remoteAudio);
  }
  pc.addEventListener('connectionstatechange', () => {
    if (!closed) options.state(pc.connectionState);
  });
  pc.addEventListener('icecandidate', ({ candidate }) => {
    if (closed || !candidate) return;
    if (peerId) void postIce(peerId, candidate);
    else pending.push(candidate);
  });

  async function negotiate(body: (local: RTCSessionDescription | null) => Promise<object> | object) {
    const markOpen = options.mark ?? (() => {});
    const tCreateOffer = performance.now();
    markOpen('pre-sdp');
    const offer = await pc.createOffer();
    const tCreateOfferDone = performance.now();
    await pc.setLocalDescription(offer);
    markOpen('sdp');
    const tSetLocalDone = performance.now();
    log(
      `[webrtc-signal] createOffer +${Math.round(tCreateOfferDone - tCreateOffer)}ms ` +
      `setLocalDescription +${Math.round(tSetLocalDone - tCreateOfferDone)}ms`,
    );
    if (closed) return;
    const offerPayload = await body(pc.localDescription);
    if (closed) return;
    const tPostStart = performance.now();
    const res = await fetch(apiUrl('/api/rtc/offer'), {
      method: 'POST',
      signal: call ? offerRequest.signal
        : AbortSignal.any([offerRequest.signal, AbortSignal.timeout(options.offerTimeoutMs)]),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(offerPayload),
    });
    const tPostHeaders = performance.now();
    if (!res.ok) {
      if (!call) throw new Error(`voice server ${res.status}`);
      const txt = await res.text().catch(() => '');
      throw new Error(`offer ${res.status}: ${txt.slice(0, 200)}`);
    }
    const bodyJson = await res.json();
    const answer = options.live ? receiveAnswer(bodyJson) : bodyJson;
    markOpen('offer-rtt');
    const tPostJson = performance.now();
    log(
      `[webrtc-signal] POST-offer headers +${Math.round(tPostHeaders - tPostStart)}ms ` +
      `json +${Math.round(tPostJson - tPostHeaders)}ms ` +
      `status=${res.status}`,
    );
    if (!answer?.peer_id) throw new Error('answer payload missing peer_id');
    if (closed) return releasePeer(answer.peer_id);
    peerId = answer.peer_id;
    const tSetRemote = performance.now();
    await pc.setRemoteDescription({ sdp: answer.sdp, type: answer.type as RTCSdpType });
    markOpen('remote-sdp');
    const tSetRemoteDone = performance.now();
    log(`[webrtc-signal] setRemoteDescription +${Math.round(tSetRemoteDone - tSetRemote)}ms`);
    if (!closed) for (const candidate of pending.splice(0)) void postIce(answer.peer_id, candidate);
  }

  async function close() {
    if (closed) return;
    closed = true;
    offerRequest.abort();
    profile?.abort();
    try { channel.close(); } catch {}
    try { pc.close(); } catch {}
    try { gain?.disconnect(); } catch {}
    try { remoteSourceNode?.disconnect(); } catch {}
    if (remoteAudio) {
      try {
        remoteAudio.pause();
        remoteAudio.srcObject = null;
        remoteAudio.remove();
      } catch {}
    }
    if (options.kind === 'meeting') options.release();
    await releasePeer(peerId);
  }

  return { pc, transceiver, channel, negotiate, close,
    get peerId() { return peerId; },
    get audio() { return remoteAudio; },
    get stream() { return remoteSourceNode?.mediaStream ?? remoteAudio?.srcObject as MediaStream | null; },
  };
}

async function releasePeer(peerId: string | null) {
  if (peerId) {
    try {
      const tPostStart = performance.now();
      const res = await fetch(apiUrl('/api/rtc/close'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ peer_id: peerId }),
      });
      const tPostDone = performance.now();
      log(`[webrtc-close] POST-close +${Math.round(tPostDone - tPostStart)}ms status=${res.status}`);
    } catch (e: any) {
      diag('[webrtc] close POST err', e?.message);
    }
  }
}

async function postIce(peerId: string, candidate: RTCIceCandidate) {
  try {
    const body = JSON.stringify({
      peer_id: peerId,
      candidate: {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex,
      },
    });
    const res = await fetch(apiUrl('/api/rtc/ice'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      diag('[webrtc] ice POST', res.status, txt.slice(0, 150));
    }
  } catch (e: any) {
    diag('[webrtc] ice POST err', e?.message);
  }
}

export function liveProfile() {
  const { agentName, agentAliases, agentAbout, meetingAgentSpeak } = settings.get();
  return { agentLabel: agentName, agentAliases, agentAbout, meetingAgentSpeak };
}

function watchProfile(channel: RTCDataChannel) {
  let previous = JSON.stringify(liveProfile());
  const update = () => {
    const profile = liveProfile();
    const current = JSON.stringify(profile);
    if (current !== previous && channel.readyState === 'open') {
      channel.send(JSON.stringify(voiceMessage.profile(profile)));
      previous = current;
    }
  };
  const lifetime = new AbortController();
  for (const event of ['parley:agent-profile', 'parley:settings-changed']) {
    window.addEventListener(event, update, { signal: lifetime.signal });
  }
  channel.addEventListener('open', update, { once: true });
  channel.addEventListener('close', () => lifetime.abort(), { once: true });
  return lifetime;
}
