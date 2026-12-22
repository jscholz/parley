// RTP carries continuous audio (including silence). The bridge marks reply
// frames at dequeue. Estimate presentation from the receiver's jitter buffer.
export function watchPlayback(pc: RTCPeerConnection, channel: RTCDataChannel,
  audio: () => HTMLAudioElement | null | undefined): void {
  let reply = '';
  let sample: number | undefined;
  let lastSent = 0;
  let delay = 0;
  let marked = 0;
  const inputSample = () => (sample ?? 0) + Math.round((performance.now() - marked) * 24);
  let origin = 0;
  let reported = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function progress(id: string, sent: number, drained = false) {
    const element = audio();
    if (element?.muted || element?.paused || channel.readyState !== 'open') return;
    const elapsed = element ? element.currentTime * 1000 - origin : sent;
    try {
      const stats = await pc.getStats();
      if (reply !== id || sent !== lastSent || channel.readyState !== 'open') return;
      let samples = sample != null ? inputSample() : 0;
      stats.forEach(s => {
        if (s.kind !== 'audio') return;
        if (sample == null && s.type === 'outbound-rtp') {
          // Opus uses 20 ms packets. Prefer the sender's sample count.
          samples = Math.round(s.totalSamplesSent / 2 || s.packetsSent * 480);
        }
        if (s.type === 'inbound-rtp' && s.jitterBufferEmittedCount) {
          delay = 1000 * s.jitterBufferDelay / s.jitterBufferEmittedCount;
        }
      });
      if (sample == null && !samples) return;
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
      if (reply && sample != null && marker.type === 'live-interrupted' && channel.readyState === 'open') {
        const element = audio();
        const position = element ? Math.round(element.currentTime * 1000 - origin - delay) : reported;
        const played = Math.max(reported, Math.min(position, lastSent));
        channel.send(JSON.stringify({ type: 'live-playback', reply_id: reply,
          played_ms: played, at_sample: inputSample(), queued_ms: 0 }));
      }
      reply = '';
      return;
    }
    if (marker?.type !== 'live-playout') return;
    clearTimeout(timer);
    // Anchor each estimate to this Sage connection's first append, even
    // when the RTP sender has been running across a reconnect.
    sample = marker.at_sample;
    lastSent = marker.sent_ms;
    marked = performance.now();
    if (reply !== marker.reply_id) {
      reply = marker.reply_id;
      origin = (audio()?.currentTime ?? 0) * 1000 - marker.sent_ms + 20;
      reported = 0;
    }
    void progress(reply, marker.sent_ms);
  });
}
