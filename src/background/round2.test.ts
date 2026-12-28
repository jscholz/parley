// Round-2 review: presence must never CREATE transcript state for a chat
// (a boot-restored snapshot would be wiped), the list must not overrule a
// newer turn state from the transcript, and a complete list clears chats
// it no longer lists.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as transcriptStore from '../transcript/store.ts';
import { applyServerTurnState } from '../transcript/turnIndicator.ts';
import { applyBackgroundEnvelope } from './store.ts';
import { initBackgroundPresence, reconcileTurnsFromList, markForChat } from './presence.ts';

const SEC = Date.now() / 1000;
const unit = { id: 'd1', kind: 'delegation', label: 'Work', status: 'running', started_at: SEC - 60, age_s: 60,
  stoppable: true, children: [{ id: 'd1:0', label: 'a', api_calls: 1 }] };

(globalThis as any).window ??= { dispatchEvent() {}, addEventListener() {} };
(globalThis as any).CustomEvent ??= class { type: string; constructor(t: string) { this.type = t; } };

describe('presence never creates transcript state', () => {
  it('a list refresh and a background envelope before hydration leave peekState null', () => {
    initBackgroundPresence();
    transcriptStore.noteTurnStart('parley:other-chat-for-lifecycle', 't0');   // lifecycle backend
    const c = 'parley:unhydrated-boot';
    reconcileTurnsFromList([{ chat_id: c, turn_active: true }], transcriptStore.liveTurnSeqSnapshot());
    applyBackgroundEnvelope({ chat_id: c, ts: SEC, ttl_s: 45, units: [unit] });
    assert.equal(transcriptStore.peekState(c), null, 'presence created an empty ChatState');
    // ...yet the marks still know.
    assert.equal(markForChat(c).kind, 'fg');
    reconcileTurnsFromList([{ chat_id: c, turn_active: false }], transcriptStore.liveTurnSeqSnapshot());
    assert.equal(markForChat(c).kind, 'bg');
    assert.equal(transcriptStore.peekState(c), null);
  });
});

describe('the list does not overrule a newer transcript turn state', () => {
  it('a /messages turnActive:true applied during the list fetch wins', () => {
    transcriptStore.noteTurnStart('parley:lc', 'x');
    const c = 'parley:open-chat';
    transcriptStore.getState(c);                      // hydrated
    const before = transcriptStore.liveTurnSeqSnapshot();
    applyServerTurnState(c, true);                     // /messages lands mid-fetch
    reconcileTurnsFromList([{ chat_id: c, turn_active: false }], before);
    assert.equal(transcriptStore.peekState(c)?.turnActive, true, 'older list clobbered a newer /messages');
  });
});

describe('chats missing from a complete list', () => {
  it('are cleared; a full page (possibly truncated) clears nothing', () => {
    transcriptStore.noteTurnStart('parley:lc2', 'y');
    const gone = 'parley:deleted-offline';
    transcriptStore.noteTurnStart(gone, 'tg');
    const rows = [{ chat_id: 'parley:still-here', turn_active: false }];
    (reconcileTurnsFromList as any)(rows, transcriptStore.liveTurnSeqSnapshot(), { complete: false });
    assert.equal(markForChat(gone).kind, 'fg');
    (reconcileTurnsFromList as any)(rows, transcriptStore.liveTurnSeqSnapshot(), { complete: true });
    assert.equal(markForChat(gone).kind, null, 'a chat gone from a complete list kept its fg mark');
  });
});

describe('transcript store rough edges', () => {
  it('setTurnActive(false) clears activeTurns', () => {
    const c = 'parley:active-turns';
    transcriptStore.noteTurnStart(c, 'a1');
    transcriptStore.setTurnActive(c, false);
    assert.deepEqual(transcriptStore.peekState(c)?.activeTurns ?? [], []);
  });

  it('a chat state created while work runs already carries the line (no extra render)', () => {
    const c = 'parley:created-with-work';
    applyBackgroundEnvelope({ chat_id: c, ts: SEC, ttl_s: 45, units: [unit] });
    let notifies = 0;
    const off = transcriptStore.subscribe((id) => { if (id === c) notifies++; });
    const s = transcriptStore.getState(c);
    off();
    assert.ok(s.background, 'new state lacks the background flag');
    assert.equal(notifies, 0);
  });
});
