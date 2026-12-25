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

// Word times (2026-12-25): web-only, on the dictation socket, for a take that
// asked. Not in the shared fixtures on purpose — the iPhone's decoder keeps
// only the fields it knows, so a fixture with words would not round-trip
// there; the phone never asks for them and never receives them.
test('voice protocol: dictation word times — start asks, transcript and final carry them; bad ones are dropped', () => {
  assert.deepEqual(encodeVoice(voiceMessage.dictationStart('c', 't', [], 1, true), 'socket'),
    { type: 'start', chat_id: 'c', take_id: 't', keyterms: [], sample_rate: 16000, resume_from: 1, words: true });
  const words = [['Hi,', 0.12, 0.4], ['there.', 0.4, 0.9]];
  assert.deepEqual(receiveDictation(JSON.stringify({ type: 'transcript', role: 'user', text: 'Hi, there.', is_final: true, words })),
    { type: 'transcript', role: 'user', text: 'Hi, there.', is_final: true, words });
  assert.deepEqual(receiveDictation(JSON.stringify({ type: 'dictation-final', id: 't', text: 'Hi, there.', words })),
    { type: 'dictation-final', id: 't', text: 'Hi, there.', words });
  for (const bad of [[['x', 1, 0.5]], [['x', -1, 0]], [['x', 0]], [[1, 0, 1]], 'x']) {
    assert.deepEqual(receiveDictation(JSON.stringify({ type: 'transcript', role: 'user', text: 'x', is_final: false, words: bad })),
      { type: 'transcript', role: 'user', text: 'x', is_final: false }, JSON.stringify(bad));
  }
  assert.throws(() => decodeVoice({ type: 'transcript', role: 'user', text: 'x', is_final: false, words: [['x', 2, 1]] }, 'socket'));
});
