import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolvePresence, type PresenceSignals } from './agentPresence.ts';

const ready = { connected: true, reconnecting: false, failed: false, muted: false, working: false, speaking: false };

test('call signal priority matches AgentPresenceState.resolve', () => {
  const state = (signals: Partial<PresenceSignals> = {}) => resolvePresence('call', { ...ready, ...signals });
  assert.equal(state({ connected: false }), 'connecting');
  assert.equal(state(), 'listening');
  assert.equal(state({ muted: true }), 'muted');
  assert.equal(state({ working: true, muted: true }), 'working');
  assert.equal(state({ speaking: true, muted: true }), 'speaking');
  assert.equal(state({ speaking: true, working: true }), 'working');
  assert.equal(state({ connected: false, reconnecting: true, speaking: true }), 'reconnecting');
  assert.equal(state({ reconnecting: true, failed: true }), 'failed');
});

test('meeting mute overrides delegation and speech', () => {
  assert.equal(resolvePresence('meeting', { ...ready, muted: true, working: true, speaking: true }), 'muted');
});
