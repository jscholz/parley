import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callOffer, meetingOffer } from './voiceOffers.ts';

const local = { type: 'offer', sdp: 'mock' } as const;
const profile = { agentLabel: '', agentAliases: [], agentAbout: '', meetingAgentSpeak: 'addressed' } as const;

// Wire snapshots from the two pre-extraction POST bodies.
test('live call preserves routing, retention, profile, voice and mic settings', () => {
  const body = callOffer(local, {
    mode: 'live', profile: { ...profile, agentAliases: [] }, liveCallSave: 'full',
    sessionId: 'session', chatId: 'chat', keyterms: ['term'], voice: 'voice', echoCancelled: true,
  });
  assert.deepEqual(body, {
    sdp: 'mock', type: 'offer', mode: 'live', liveCallSave: 'full',
    agentLabel: '', agentAliases: [], agentAbout: '', meetingAgentSpeak: 'addressed',
    conv_name: 'session', keyterms: ['term'], voice: 'voice', chat_id: 'chat', echoCancelled: true,
    callCues: 'output',
  });
});

test('meeting keeps capture clock, fallback label and independent retention', () => {
  const body = meetingOffer(local, { ...profile, agentAliases: [] }, 'capture', 125, false, 'chat');
  assert.deepEqual(body, {
    type: 'offer', capture_id: 'capture', recorder_ms: 125, sdp: 'mock', mode: 'live',
    meeting: 'Agent', echoCancelled: false, agentLabel: '', agentAliases: [],
    agentAbout: '', meetingAgentSpeak: 'addressed', chat_id: 'chat', liveCallSave: 'off',
  });
});
