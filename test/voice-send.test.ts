import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callOffer, meetingOffer, voiceMessage } from '../src/audio/realtime/voiceProtocol.ts';

const profile = { agentLabel: 'A', agentAliases: ['B'], agentAbout: 'C', meetingAgentSpeak: 'addressed' };
const local = { type: 'offer', sdp: 'mock' } as const;
// Keep the old literals independent of the codec, including insertion order.
for (const [actual, original] of [
  [voiceMessage.barge(), { type: 'barge' }],
  [voiceMessage.keepalive(), { type: 'live-keepalive' }],
  [voiceMessage.cameraOff(), { type: 'live-camera-off' }],
  [voiceMessage.frame(7, 0, 2, 'abc'), { type: 'live-frame', id: 7, part: 0, parts: 2, data: 'abc' }],
  [voiceMessage.mute(true), { type: 'meeting-mute', muted: true }],
  [voiceMessage.mute(false), { type: 'meeting-mute', muted: false }],
  [voiceMessage.profile(profile), { type: 'agent-profile', ...profile }],
  [voiceMessage.playback('r', 80, 24000, 40),
    { type: 'live-playback', reply_id: 'r', played_ms: 80, at_sample: 24000, queued_ms: 40 }],
  [voiceMessage.playback('r', 90, 24240, 0),
    { type: 'live-playback', reply_id: 'r', played_ms: 90, at_sample: 24240, queued_ms: 0 }],
  [callOffer(local, { mode: 'live', profile, liveCallSave: 'full', sessionId: 's', chatId: 'c',
    keyterms: ['a'], voice: 'v', echoCancelled: true }),
    { sdp: 'mock', type: 'offer', mode: 'live', liveCallSave: 'full', ...profile,
      conv_name: 's', keyterms: ['a'], voice: 'v', chat_id: 'c', echoCancelled: true, callCues: 'output' }],
  [meetingOffer(local, profile, 'cap', 100, false, 'c'),
    { type: 'offer', capture_id: 'cap', recorder_ms: 100, sdp: 'mock', mode: 'live',
      meeting: 'A', echoCancelled: false, ...profile, chat_id: 'c', liveCallSave: 'off' }],
] as const) {
  test('web voice JSON order: ' + original.type, () => {
    assert.equal(JSON.stringify(actual), JSON.stringify(original));
  });
}
