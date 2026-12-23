import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeVoice, encodeVoice } from './voiceProtocol.ts';

const fixtures = new URL('../../../contracts/voice-events-fixtures.json', import.meta.url);
for (const c of JSON.parse(readFileSync(fixtures, 'utf8'))) {
  test('voice protocol: ' + c.name, () => {
    const decode = () => decodeVoice(c.wire, c.transport);
    if (c.received || (c.decoded && c.direction === 'bridge')) {
      assert.deepEqual(decodeVoice(c.wire, c.transport, 'receiving'), c.received ?? c.decoded);
    }
    if (c.error) return assert.throws(decode, { message: c.error });
    const event = decode();
    assert.deepEqual(event, c.decoded);
    if (event) assert.deepEqual(encodeVoice(event, c.transport), c.decoded);
  });
}
