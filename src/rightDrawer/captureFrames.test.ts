/**
 * @fileoverview The doc reader's frame list cache (live #8): a list is
 * reused only briefly, an empty answer is never kept, and a purge forgets
 * it. Strip-only TS.
 */
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fetchFrames, forgetFrames, LIST_TTL_MS } from './captureFrames.ts';

let answers: Array<Array<{ t_ms: number }>> = [];
let calls = 0;
beforeEach(() => {
  answers = [];
  calls = 0;
  (globalThis as any).fetch = async () => {
    calls += 1;
    const frames = answers.shift() ?? [];
    return { ok: true, json: async () => ({ frames }) };
  };
});

describe('fetchFrames', () => {
  it('reuses a list for a minute, never keeps an empty one, and forgets on purge', async () => {
    answers = [[], [{ t_ms: 2000 }, { t_ms: 1000 }], [{ t_ms: 1000 }]];
    assert.deepEqual(await fetchFrames('cap_a', 0), []);
    assert.deepEqual(await fetchFrames('cap_a', 1), [{ t_ms: 1000 }, { t_ms: 2000 }], 'an empty answer was not cached');
    assert.equal(calls, 2);
    await fetchFrames('cap_a', 1 + LIST_TTL_MS - 1);
    assert.equal(calls, 2, 'cached within the window');
    await fetchFrames('cap_a', 1 + LIST_TTL_MS);
    assert.equal(calls, 3, 'asked again after it');
    forgetFrames('cap_a');
    answers = [[]];
    assert.deepEqual(await fetchFrames('cap_a', 2 + LIST_TTL_MS), []);
    assert.equal(calls, 4);
  });
});
