// Stream (re)open → list refresh: only visible tabs, only on a RE-open,
// and coalesced (one in flight, none right after one finished).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { shouldRefreshOnStreamOpen } from './refreshGate.ts';

describe('shouldRefreshOnStreamOpen', () => {
  const base = { visible: true, firstOpen: false, inFlight: false, lastDoneAt: 0, now: 10_000 };
  it('refreshes a visible tab on a re-open', () => assert.equal(shouldRefreshOnStreamOpen(base), true));
  it('not from a hidden tab', () => assert.equal(shouldRefreshOnStreamOpen({ ...base, visible: false }), false));
  it('not on the first open (boot refreshes anyway)', () => assert.equal(shouldRefreshOnStreamOpen({ ...base, firstOpen: true }), false));
  it('not while one is in flight', () => assert.equal(shouldRefreshOnStreamOpen({ ...base, inFlight: true }), false));
  it('not right after one finished', () => assert.equal(shouldRefreshOnStreamOpen({ ...base, lastDoneAt: 9_000 }), false));
});
