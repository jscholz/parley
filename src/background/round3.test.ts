// Round-3 review: absence from a list never clears anything; list-derived
// foreground has a ttl; the list → transcript handover is a pure read that
// no ChatState creation path can break.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as transcriptStore from '../transcript/store.ts';
import { applyBackgroundEnvelope, backgroundUnits } from './store.ts';
import { initBackgroundPresence, reconcileTurnsFromList, markForChat } from './presence.ts';

const NOW = Date.now();
const SEC = NOW / 1000;
const unit = { id: 'd1', kind: 'delegation', label: 'Work', status: 'running', started_at: SEC - 60, age_s: 60,
  stoppable: true, children: [{ id: 'd1:0', label: 'a', api_calls: 1 }] };

(globalThis as any).window ??= { dispatchEvent() {}, addEventListener() {} };
(globalThis as any).CustomEvent ??= class { type: string; constructor(t: string) { this.type = t; } };
initBackgroundPresence();
transcriptStore.noteTurnStart('parley:r3-lifecycle', 't');   // a turn-bracketing backend

const reconcile = reconcileTurnsFromList as (rows: any[], seq: Map<string, number>, opts?: any) => void;

describe('absence from a list clears nothing', () => {
  it('an empty (soft-failed) list response keeps turns and background work', () => {
    const c = 'parley:r3-busy';
    transcriptStore.noteTurnStart(c, 'b1');
    applyBackgroundEnvelope({ chat_id: c, ts: SEC, ttl_s: 45, units: [unit] });
    reconcile([], transcriptStore.liveTurnSeqSnapshot(), { complete: true });
    assert.equal(markForChat(c).kind, 'fg');
    assert.equal(backgroundUnits(c).length, 1);
  });

  it("a new chat's first turn survives a list that does not contain it yet", () => {
    const n = 'parley:r3-new';
    transcriptStore.noteTurnStart(n, 'n1');
    reconcile([{ chat_id: 'parley:r3-older', turn_active: false }], transcriptStore.liveTurnSeqSnapshot(), { complete: true });
    assert.equal(transcriptStore.peekState(n)?.turnActive, true);
    assert.equal(markForChat(n).kind, 'fg');
  });
});

describe('list-derived foreground expires', () => {
  it('lapses ~3 list intervals after the last row that said active', () => {
    const c = 'parley:r3-stale';
    reconcile([{ chat_id: c, turn_active: true }], transcriptStore.liveTurnSeqSnapshot(), { now: NOW });
    assert.equal(markForChat(c, NOW + 1_000).kind, 'fg');
    reconcile([{ chat_id: c, turn_active: true }], transcriptStore.liveTurnSeqSnapshot(), { now: NOW + 10_000 });
    assert.equal(markForChat(c, NOW + 20_000).kind, 'fg', 'a confirming row extends it');
    assert.equal(markForChat(c, NOW + 40_000).kind, null, 'never confirmed again: lapses');
  });
});

describe('handover is a pure read', () => {
  const listActive = (c: string) => reconcile([{ chat_id: c, turn_active: true }], transcriptStore.liveTurnSeqSnapshot(), { now: Date.now() });

  it('a typing pulse creating state keeps the mark', () => {
    const c = 'parley:r3-typing';
    listActive(c);
    transcriptStore.setTurnStatus(c, '');
    assert.equal(markForChat(c).kind, 'fg');
  });

  it('a cache-first switch-in (setDurable) keeps the mark', () => {
    const c = 'parley:r3-cache';
    listActive(c);
    transcriptStore.setDurable(c, [], { firstId: null, hasMore: false });
    assert.equal(markForChat(c).kind, 'fg');
  });

  it('a silent getState keeps the mark, and no zombie survives a later clearAll', () => {
    const c = 'parley:r3-silent';
    listActive(c);
    transcriptStore.getState(c);
    assert.equal(markForChat(c).kind, 'fg');
    reconcile([{ chat_id: c, turn_active: false }], transcriptStore.liveTurnSeqSnapshot(), { now: Date.now() });
    assert.equal(markForChat(c).kind, null);
    transcriptStore.clearAll(c);
    assert.equal(markForChat(c).kind, null, 'a zombie list flag came back');
  });

  it('once the transcript has its own turn state, that decides', () => {
    const c = 'parley:r3-known';
    listActive(c);
    transcriptStore.noteTurnStart(c, 'k1');
    transcriptStore.noteTurnEnd(c, 'k1', undefined, 'success', 0);
    assert.equal(markForChat(c).kind, null);
  });
});

