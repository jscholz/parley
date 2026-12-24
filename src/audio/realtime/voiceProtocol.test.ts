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

// The web dictation link builds its messages with these; they must be the
// shared fixtures' shapes (the iPhone and the bridge decode the same JSON).
import { voiceMessage, receiveDictation } from './voiceProtocol.ts';
test('voice protocol: dictation constructors match the shared fixtures', () => {
  const cases = JSON.parse(readFileSync(fixtures, 'utf8'));
  const byName = (n: string) => cases.find((c: any) => c.name === n);
  assert.deepEqual(encodeVoice(voiceMessage.dictationStart('c', 't', [], 2), 'socket'), byName('dictation start').decoded);
  assert.deepEqual(encodeVoice(voiceMessage.dictationFinish(true), 'socket'), byName('dictation finish').decoded);
  assert.deepEqual(receiveDictation(JSON.stringify(byName('dictation final error').wire)), byName('dictation final error').decoded);
  assert.equal(receiveDictation(JSON.stringify({ type: 'future' })), null);
  assert.throws(() => receiveDictation(new ArrayBuffer(4)));
});
