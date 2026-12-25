/**
 * Which origin a client may claim on POST /api/parley/messages. `live_cancel`
 * hides a message and the agent's reply to it, so it holds for exactly the
 * stop a live call sends for a withdrawn hand-over and nothing else.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { claimedOrigin } from '../messageOrigins.ts';

test('live_ask is claimed as before', () => {
  assert.equal(claimedOrigin('live_ask', 'Look it up', undefined), 'live_ask');
});

test('live_cancel holds only for a bare /stop', () => {
  assert.equal(claimedOrigin('live_cancel', '/stop', undefined), 'live_cancel');
  assert.equal(claimedOrigin('live_cancel', ' /stop\n', []), 'live_cancel');
  for (const text of ['/reset', 'Book the table', '/stop now', '/steer x', ''])
    assert.equal(claimedOrigin('live_cancel', text, undefined), undefined, text);
  assert.equal(claimedOrigin('live_cancel', '/stop', [{ type: 'image' }]), undefined);
});

test('anything else is no origin', () => {
  for (const origin of ['parley', 'backend', 'LIVE_CANCEL', 7, null, undefined])
    assert.equal(claimedOrigin(origin, '/stop', undefined), undefined);
});
