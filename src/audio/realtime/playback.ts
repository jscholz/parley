// RTP carries continuous audio (including silence). The bridge marks reply
// frames at dequeue. Estimate presentation from the receiver's jitter buffer.
export function watchPlayback(pc: RTCPeerConnection, channel: RTCDataChannel,
  audio: () => HTMLAudioElement | null | undefined): void {
  let reply = '';
  let origin = 0;
  let reported = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function progress(id: string, sent: number, drained = false) {
    const element = audio();
    if (element?.muted || element?.paused || channel.readyState !== 'open') return;
    const elapsed = element ? element.currentTime * 1000 - origin : sent;
    try {
      const stats = await pc.getStats();
      let samples = 0;
      let delay = 0;
      stats.forEach(s => {
        if (s.kind !== 'audio') return;
        if (s.type === 'outbound-rtp') {
          // Opus uses 20 ms packets. Prefer the sender's sample count.
          samples = Math.round(s.totalSamplesSent / 2 || s.packetsSent * 480);
        }
        if (s.type === 'inbound-rtp' && s.jitterBufferEmittedCount) {
          delay = 1000 * s.jitterBufferDelay / s.jitterBufferEmittedCount;
        }
      });
      if (reply !== id || !samples || channel.readyState !== 'open') return;
      const played = Math.min(sent, Math.round(elapsed - (drained && !element ? 0 : delay)));
      if (played > reported) {
        channel.send(JSON.stringify({ type: 'live-playback', reply_id: id,
          played_ms: played, at_sample: samples, queued_ms: sent - played }));
        reported = played;
      }
      // The last packet may still be in the jitter buffer at queue drain.
      if (!drained && played < sent) {
        clearTimeout(timer);
        timer = setTimeout(() => void progress(id, sent, true), sent - played + 20);
      }
    } catch { /* Stats are best effort during teardown. */ }
  }

  channel.addEventListener('message', ({ data }) => {
    let marker;
    try { marker = JSON.parse(data); } catch { return; }
    if (marker?.type === 'live-interrupted' || marker?.state === 'reconnecting') {
      clearTimeout(timer);
      reply = '';
      return;
    }
    if (marker?.type !== 'live-playout') return;
    clearTimeout(timer);
    if (reply !== marker.reply_id) {
      reply = marker.reply_id;
      origin = (audio()?.currentTime ?? 0) * 1000 - marker.sent_ms + 20;
      reported = 0;
    }
    void progress(reply, marker.sent_ms);
  });
}
