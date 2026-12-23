import { test } from 'node:test';
import assert from 'node:assert/strict';
import { meetingMicConstraints } from './web.ts';

test('only browser echo with an included agent changes room capture', () => {
  assert.deepEqual(meetingMicConstraints(true, 'browser'), {
    echoCancellation: true, advanced: [{ echoCancellation: 'remote-only' }],
    noiseSuppression: false, autoGainControl: true,
  });
  for (const included of [false, true]) {
    for (const mode of ['browser', 'server']) {
      for (const capabilities of [[], [true, false], [true, false, 'remote-only']]) {
        const echoCancellation = included && mode === 'browser'
          ? (capabilities.length === 3 ? 'remote-only' : true) : false;
        assert.deepEqual(meetingMicConstraints(included, mode, capabilities),
          { echoCancellation, noiseSuppression: false, autoGainControl: true });
      }
    }
  }
});
