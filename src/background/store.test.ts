// Background store wiring: what reaches subscribers and the transcript.
// A progress update / keepalive must not re-project the transcript (zero
// transcript notifications) and an unchanged keepalive notifies nobody.
// A deleted chat and a missed turn_end both clear the working mark.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyBackgroundEnvelope, applyBackgroundList, backgroundUnits, clearBackground,
  subscribeBackground, resetBackgroundForTests,
} from './store.ts';
import * as transcriptStore from '../transcript/store.ts';
import { reconcileTurnsFromList, markForChat } from './presence.ts';

const NOW = 1_767_000_000_000;
const SEC = NOW / 1000;
const unit = (calls = 3, status = 'running') => ({ id: 'd1', kind: 'delegation', label: 'Work', status, started_at: SEC - 60,
  age_s: 60, stoppable: true, children: [{ id: 'd1:0', label: 'a', api_calls: calls, idle_s: 0.5 }] });

describe('background store', () => {
  beforeEach(() => resetBackgroundForTests());

  it('progress updates reach subscribers but never the transcript; keepalives reach nobody', () => {
    const chat = 'parley:bg-store-1';
    const seen: string[][] = [];
    subscribeBackground((c) => seen.push([...c]));
    // Mirror what presence does on change (presence only, no content).
    subscribeBackground((c) => { for (const id of c) transcriptStore.setBackground(id, backgroundUnits(id, NOW + 31_000).length > 0); });
    transcriptStore.getState(chat);       // a loaded chat (presence never creates one)
    let transcriptNotifies = 0;
    const off = transcriptStore.subscribe((id) => { if (id === chat) transcriptNotifies++; });
    applyBackgroundEnvelope({ chat_id: chat, ts: SEC, ttl_s: 45, units: [unit(3)] }, NOW);
    assert.equal(transcriptNotifies, 1);                  // the line appears
    applyBackgroundEnvelope({ chat_id: chat, ts: SEC + 10, ttl_s: 45, units: [unit(9)] }, NOW + 10_000);
    applyBackgroundEnvelope({ chat_id: chat, ts: SEC + 30, ttl_s: 45, units: [unit(9)] }, NOW + 30_000);   // keepalive
    applyBackgroundList([{ chat_id: chat, background: [unit(9)] }], NOW + 30_001, NOW + 30_002);           // same list row
    assert.equal(transcriptNotifies, 1, 'a progress update / keepalive re-projected the transcript');
    assert.deepEqual(seen, [[chat], [chat]], 'only appear + the visible count change notify');
    off();
  });

  it('a deleted chat drops at once', () => {
    const chat = 'parley:bg-store-2';
    applyBackgroundEnvelope({ chat_id: chat, ts: SEC, units: [unit()] });
    clearBackground(chat);
    assert.equal(backgroundUnits(chat).length, 0);
  });
});

describe('foreground mark reconcile', () => {
  it('only a turn-bracketing backend shows it; the list clears a missed turn_end', () => {
    const chat = 'parley:fg-1';
    transcriptStore.resetTurnLifecycleBackend();
    transcriptStore.setTurnActive(chat, true);               // inferred (typing) — not a mark
    assert.equal(markForChat(chat).kind, null);
    transcriptStore.noteTurnStart(chat, 't1');               // lifecycle backend now
    assert.equal(markForChat(chat).kind, 'fg');
    // A list fetched while a bracket landed must not override it...
    const before = transcriptStore.liveTurnSeqSnapshot();
    transcriptStore.noteTurnStart(chat, 't2');
    reconcileTurnsFromList([{ chat_id: chat, turn_active: false }], before);
    assert.equal(markForChat(chat).kind, 'fg');
    // ...but a list with no newer bracket clears the stuck flag.
    reconcileTurnsFromList([{ chat_id: chat, turn_active: false }], transcriptStore.liveTurnSeqSnapshot());
    assert.equal(markForChat(chat).kind, null);
    // and sets it for a turn that started before this client knew.
    reconcileTurnsFromList([{ chat_id: chat, turn_active: true }], transcriptStore.liveTurnSeqSnapshot());
    assert.equal(markForChat(chat).kind, 'fg');
    transcriptStore.resetTurnLifecycleBackend();
  });
});

describe('transcript state rebuilt', () => {
  it('the live-line flag comes back after clearAll without any background change', async () => {
    const { initBackgroundPresence } = await import('./presence.ts');
    (globalThis as any).window ??= { dispatchEvent() {}, addEventListener() {} };
    (globalThis as any).CustomEvent ??= class { type: string; constructor(t: string) { this.type = t; } };
    initBackgroundPresence();
    const chat = 'parley:bg-heal';
    transcriptStore.getState(chat);
    applyBackgroundEnvelope({ chat_id: chat, ts: SEC, units: [unit()] });
    assert.ok(transcriptStore.peekState(chat)?.background);
    transcriptStore.clearAll(chat);
    transcriptStore.getState(chat);
    transcriptStore.setTurnStatus(chat, 'x');     // any notify for the chat (a resume)
    assert.ok(transcriptStore.peekState(chat)?.background, 'flag not restored');
  });
});
