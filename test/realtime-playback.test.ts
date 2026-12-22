import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchPlayback } from '../src/audio/realtime/playback.ts';

test('live playout reports use the mic clock and respect mute and interruption', async () => {
  const sent: unknown[] = [];
  const channel = Object.assign(new EventTarget(), {
    readyState: 'open', send: (data: string) => sent.push(JSON.parse(data)),
  });
  const pc = { getStats: async () => [
    { type: 'outbound-rtp', kind: 'audio', packetsSent: 50 },
    { type: 'inbound-rtp', kind: 'audio', jitterBufferDelay: 2, jitterBufferEmittedCount: 100 },
  ] };
  const audio = { currentTime: 10, muted: false };
  watchPlayback(pc as unknown as RTCPeerConnection, channel as unknown as RTCDataChannel, () => audio as HTMLAudioElement);
  const emit = (event: object) => channel.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(event) }));
  const marker = { type: 'live-playout', reply_id: 'r', sent_ms: 20 };
  emit(marker);
  await Promise.resolve();
  audio.currentTime += 0.1;
  emit({ ...marker, sent_ms: 120 });
  await Promise.resolve();
  audio.muted = true;
  emit({ ...marker, sent_ms: 220 });
  audio.muted = false;
  emit({ ...marker, sent_ms: 320 });
  emit({ type: 'live-interrupted' });
  await Promise.resolve();
  assert.deepEqual(sent, [
    { type: 'live-playback', reply_id: 'r', played_ms: 80, queued_ms: 40, at_sample: 24000 },
  ]);
});
