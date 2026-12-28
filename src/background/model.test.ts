// Background work presence — the pure decisions (src/background/model.ts):
// envelope / list → per-chat state with ordering, replay and ttl rules;
// the one-mark precedence (foreground > background > nothing, unread
// alongside); and the words the row, live line and Activity show.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEnvelope, applyList, clearChat, expire, unitsOf, markFor, strongestKind, agentCount,
  formatElapsed, childMeta, liveLineText, midSentence, unitSubline, quietText, DEFAULT_TTL_S,
  sameView, stopErrorText,
  type BackgroundState, type BackgroundUnit, type ClientUnit,
} from './model.ts';
import { tailKeyOf } from '../transcript/keys.ts';
import { project } from '../transcript/projection.ts';
import type { ChatState } from '../transcript/types.ts';

const NOW = 1_767_000_000_000;      // local ms
const SEC = NOW / 1000;              // sender clock in the same domain for these tests
const CHAT = 'parley:abc';

function unit(over: Partial<BackgroundUnit> = {}): BackgroundUnit {
  return {
    id: 'deleg_1', kind: 'delegation', label: 'Evidence hunt', status: 'running', started_at: SEC - 240,
    children: [
      { id: 'deleg_1:0', label: 'Find primary evidence for the home-office deduction', api_calls: 27, tool: 'web_search', idle_s: 0.4 },
      { id: 'deleg_1:1', label: 'Collect 2026 donation receipts from mail', api_calls: 16, idle_s: 5 },
    ],
    stoppable: true,
    ...over,
  };
}

const empty: BackgroundState = new Map();

describe('applyEnvelope', () => {
  it('sets, updates in place, and clears with units: []', () => {
    let s = applyEnvelope(empty, { chat_id: CHAT, ts: SEC, ttl_s: 45, units: [unit()] }, NOW);
    assert.equal(unitsOf(s, CHAT, NOW).length, 1);
    assert.equal(s.get(CHAT)!.expiresAt, NOW + 45_000);
    s = applyEnvelope(s, { chat_id: CHAT, ts: SEC + 10, ttl_s: 45, units: [unit({ children: [{ label: 'x', api_calls: 50 }] })] }, NOW + 10_000);
    assert.equal(unitsOf(s, CHAT, NOW + 10_000)[0].children[0].api_calls, 50);
    s = applyEnvelope(s, { chat_id: CHAT, ts: SEC + 20, ttl_s: 45, units: [] }, NOW + 20_000);
    assert.equal(unitsOf(s, CHAT, NOW + 20_000).length, 0);
  });

  it('never walks back past a newer envelope', () => {
    const s1 = applyEnvelope(empty, { chat_id: CHAT, ts: SEC + 10, units: [unit({ status: 'stalling' })] }, NOW);
    const s2 = applyEnvelope(s1, { chat_id: CHAT, ts: SEC, units: [unit()] }, NOW + 1);
    assert.equal(s2, s1);
    assert.equal(unitsOf(s2, CHAT, NOW)[0].status, 'stalling');
  });

  it('ignores every replay (live-only by contract; the list carries current state)', () => {
    assert.equal(applyEnvelope(empty, { chat_id: CHAT, ts: SEC - 5, ttl_s: 45, units: [unit()], _replay: true }, NOW), empty);
  });

  it('a clear leaves a tombstone: an older envelope cannot resurrect finished work', () => {
    let s = applyEnvelope(empty, { chat_id: CHAT, ts: SEC, units: [unit()] }, NOW);
    s = applyEnvelope(s, { chat_id: CHAT, ts: SEC + 10, units: [] }, NOW + 100);
    const late = applyEnvelope(s, { chat_id: CHAT, ts: SEC + 5, units: [unit()] }, NOW + 200);
    assert.equal(late, s);
    assert.equal(unitsOf(late, CHAT, NOW + 200).length, 0);
    // ...and the tombstone retires on its own ttl.
    assert.equal(expire(s, NOW + 100 + 45_000).has(CHAT), false);
  });

  it('clearing an unknown chat is a no-op (same map); junk units are dropped', () => {
    assert.equal(applyEnvelope(empty, { chat_id: CHAT, ts: SEC, units: [] }, NOW), empty);
    const s = applyEnvelope(empty, { chat_id: CHAT, ts: SEC, units: [null, { nope: 1 }, unit()] as unknown[] }, NOW);
    assert.equal(unitsOf(s, CHAT, NOW).length, 1);
  });
});

describe('ttl expiry', () => {
  it('lapses without a newer envelope; a keepalive extends it', () => {
    let s = applyEnvelope(empty, { chat_id: CHAT, ts: SEC, ttl_s: 45, units: [unit()] }, NOW);
    assert.equal(unitsOf(s, CHAT, NOW + 44_000).length, 1);
    assert.equal(unitsOf(s, CHAT, NOW + 45_000).length, 0);
    s = applyEnvelope(s, { chat_id: CHAT, ts: SEC + 20, ttl_s: 45, units: [unit()] }, NOW + 20_000);
    assert.equal(expire(s, NOW + 50_000), s);
    assert.equal(expire(s, NOW + 65_000).has(CHAT), false);
  });
});

describe('applyList (late joiners)', () => {
  it('fills from list rows and clears chats listed without units', () => {
    let s = applyList(empty, [{ chat_id: CHAT, background: [unit()] }, { chat_id: 'parley:idle' }], NOW - 100, NOW);
    assert.equal(unitsOf(s, CHAT, NOW).length, 1);
    assert.equal(s.get(CHAT)!.expiresAt, NOW + DEFAULT_TTL_S * 1000);
    s = applyList(s, [{ chat_id: CHAT }], NOW + 1, NOW + 2);
    assert.equal(unitsOf(s, CHAT, NOW + 2).length, 0);
  });

  it('RACE: a list fetched before a clear cannot bring the work back', () => {
    // t0: list fetch starts (server still lists the unit) · t0+100: units [] arrives
    // · t0+200: the old list response lands.
    let s = applyEnvelope(empty, { chat_id: CHAT, ts: SEC - 10, units: [unit()] }, NOW - 10_000);
    s = applyEnvelope(s, { chat_id: CHAT, ts: SEC + 0.1, units: [] }, NOW + 100);
    const after = applyList(s, [{ chat_id: CHAT, background: [unit()] }], NOW, NOW + 200);
    assert.equal(unitsOf(after, CHAT, NOW + 200).length, 0);
    // A list fetched AFTER the clear that lists work again = genuinely new work.
    const fresh = applyList(s, [{ chat_id: CHAT, background: [unit({ id: 'deleg_2' })] }], NOW + 150, NOW + 300);
    assert.equal(unitsOf(fresh, CHAT, NOW + 300)[0].id, 'deleg_2');
  });

  it('a deleted chat is cleared and stays cleared against in-flight data', () => {
    let s = applyEnvelope(empty, { chat_id: CHAT, ts: SEC, units: [unit()] }, NOW);
    s = clearChat(s, CHAT, NOW + 50);
    assert.equal(unitsOf(s, CHAT, NOW + 50).length, 0);
    assert.equal(unitsOf(applyList(s, [{ chat_id: CHAT, background: [unit()] }], NOW + 10, NOW + 60), CHAT, NOW + 60).length, 0);
  });

  it('an envelope newer than the fetch wins over the list', () => {
    const s = applyEnvelope(empty, { chat_id: CHAT, ts: SEC, units: [unit()] }, NOW);
    assert.equal(applyList(s, [{ chat_id: CHAT }], NOW - 500, NOW + 100), s);
  });
});

describe('the one mark', () => {
  it('foreground beats background beats nothing; unread rides along', () => {
    const units = [unit()];
    assert.equal(markFor(true, units, 3).kind, 'fg');
    assert.equal(markFor(true, units, 3).unread, 3);
    const bg = markFor(false, units, 2);
    assert.equal(bg.kind, 'bg');
    assert.equal(bg.count, 2);
    assert.equal(bg.unread, 2);
    assert.equal(bg.label, '2 background agents working');
    assert.equal(markFor(false, [], 4).kind, null);
  });

  it('all stalling → quiet; a single agent reads singular', () => {
    const m = markFor(false, [unit({ status: 'stalling', children: [{ label: 'a', api_calls: 1, idle_s: 300 }] })], 0);
    assert.equal(m.quiet, true);
    assert.equal(m.label, '1 background agent quiet');
  });

  it('brand: strongest state anywhere', () => {
    assert.equal(strongestKind([null, 'bg', null]), 'bg');
    assert.equal(strongestKind(['bg', 'fg']), 'fg');
    assert.equal(strongestKind([]), null);
  });

  it('a unit with no children still counts as one agent', () => {
    assert.equal(agentCount([unit({ children: [] }), unit({ id: 'd2' })]), 3);
  });
});

describe('words', () => {
  it('elapsed is coarse (local start ms)', () => {
    assert.equal(formatElapsed(NOW - 20_000, NOW), '<1 min');
    assert.equal(formatElapsed(NOW - 240_000, NOW), '4 min');
    assert.equal(formatElapsed(NOW - 3_900_000, NOW), '1 h 5 min');
    assert.equal(formatElapsed(NOW - 7_200_000, NOW), '2 h');
    assert.equal(formatElapsed(0, NOW), '');
  });

  it('CLOCK SKEW: elapsed uses the sender\'s age, not the two clocks', () => {
    // Sender clock 10 min behind the receiver: started_at/ts are "old".
    const skew = 600;
    for (const env of [
      { chat_id: CHAT, ts: SEC - skew, units: [{ ...unit({ started_at: SEC - skew - 240 }), age_s: 240 }] },
      { chat_id: CHAT, ts: SEC - skew, units: [unit({ started_at: SEC - skew - 240 })] },   // no age_s: ts − started_at
    ]) {
      const u = unitsOf(applyEnvelope(empty, env, NOW), CHAT, NOW)[0];
      assert.equal(formatElapsed(u.startedLocal, NOW), '4 min');
      assert.equal(formatElapsed(u.startedLocal, NOW + 60_000), '5 min');
    }
    // A list row (no ts) with age_s.
    const l = unitsOf(applyList(empty, [{ chat_id: CHAT, background: [{ ...unit({ started_at: 1 }), age_s: 120 }] }], NOW - 1, NOW), CHAT, NOW)[0];
    assert.equal(formatElapsed(l.startedLocal, NOW), '2 min');
  });

  it('stop failures: only the agent\'s own nothing_running reads as finished', () => {
    assert.equal(stopErrorText(404, 'nothing_running'), 'Nothing is running there any more.');
    assert.equal(stopErrorText(404, 'unsupported'), 'This agent cannot stop background work.');
    assert.equal(stopErrorText(404), 'This agent cannot stop background work.');
    assert.equal(stopErrorText(501, 'unsupported'), 'This agent cannot stop background work.');
    assert.equal(stopErrorText(0, 'network'), 'Could not stop the background work.');
  });

  it('child lines: active now / between steps / quiet / finishing', () => {
    const u = unit();
    assert.equal(childMeta(u.children[0], 'running'), '27 calls · web_search · active now');
    assert.equal(childMeta(u.children[1], 'running'), '16 calls · between steps · 5 s ago');
    assert.equal(childMeta({ label: 'x', api_calls: 1, idle_s: 130 }, 'running'), '1 call · between steps · 2 min ago');
    assert.equal(childMeta({ label: 'x', api_calls: 3, idle_s: 300 }, 'stalling'), '3 calls · quiet 5 min');
    assert.equal(childMeta({ label: 'x', api_calls: 0 }, 'finalizing'), 'finishing');
    assert.equal(quietText(undefined), 'quiet 1 min');
  });

  it('live line text', () => {
    const t = liveLineText([unit()]);
    assert.deepEqual(t, { head: '2 agents working', label: 'evidence hunt', calls: '43 calls', quiet: false });
    const two = liveLineText([unit(), unit({ id: 'd2', label: 'PDF exports', children: [{ label: 'y', api_calls: 0 }] })]);
    assert.equal(two.head, '3 agents working');
    assert.equal(two.label, 'evidence hunt and 1 more');
    assert.equal(liveLineText([unit({ children: [{ label: 'z', api_calls: 0 }] })]).calls, '');
    assert.equal(midSentence('PDF exports'), 'PDF exports');
  });

  it('Activity sub-line', () => {
    const cu = (o: Partial<BackgroundUnit> = {}): ClientUnit => ({ ...unit(o), startedLocal: NOW - 240_000 });
    assert.equal(unitSubline(cu(), 'Tax return support', NOW), 'Tax return support · 2 agents · 4 min');
    assert.equal(unitSubline(cu({ status: 'stalling', idle_s: 180 }), 'T', NOW), 'T · 2 agents · quiet 3 min');
  });
});

describe('projection places the live line', () => {
  function state(over: Partial<ChatState> = {}): ChatState {
    return {
      durable: [
        { id: 1, role: 'user', content: 'go', created_at: SEC - 300, parley_id: 'umsg_1' } as any,
        { id: 2, role: 'assistant', content: 'started two agents', created_at: SEC - 290, parley_id: 'msg_2' } as any,
      ],
      inflight: [], pendingSends: [], decorations: [],
      pagination: { firstId: 1, hasMore: false, lastId: null, hasMoreNewer: false },
      turnStatus: null, turnActive: false, turnLifecycle: true,
      ...over,
    };
  }

  it('after the last row, survives a running turn (before the turn-status line)', () => {
    const bg = { chatId: CHAT };
    const idle = project(state({ background: bg }));
    assert.equal(idle[idle.length - 1].kind, 'bgWork');
    assert.equal(idle[idle.length - 1].key, 'turn:background');
    const busy = project(state({ background: bg, turnActive: true }));
    const kinds = busy.map(s => s.kind);
    assert.ok(kinds.includes('bgWork'), kinds.join(','));
    assert.equal(kinds[kinds.length - 1], 'turnStatus');
    assert.equal(kinds[kinds.length - 2], 'bgWork');
  });

  it('absent without units and in a deep window', () => {
    assert.ok(!project(state()).some(s => s.kind === 'bgWork'));
    const deep = project(state({ background: { chatId: CHAT },
      pagination: { firstId: 1, hasMore: true, lastId: 2, hasMoreNewer: true } }));
    assert.ok(!deep.some(s => s.kind === 'bgWork'));
  });
});

describe('keepalives are not changes', () => {
  it('same view for a renewal, a same-content list row, a sub-10 s idle drift', () => {
    const s1 = applyEnvelope(empty, { chat_id: CHAT, ts: SEC, units: [unit()] }, NOW);
    const s2 = applyEnvelope(s1, { chat_id: CHAT, ts: SEC + 20, units: [unit({ children: [
      { id: 'deleg_1:0', label: 'Find primary evidence for the home-office deduction', api_calls: 27, tool: 'web_search', idle_s: 1.1 },
      { id: 'deleg_1:1', label: 'Collect 2026 donation receipts from mail', api_calls: 16, idle_s: 8 },
    ] })] }, NOW + 20_000);
    assert.notEqual(s2.get(CHAT), s1.get(CHAT));             // ttl renewed
    assert.equal(sameView(s1.get(CHAT), s2.get(CHAT)), true);  // nothing to repaint
    const s3 = applyList(s2, [{ chat_id: CHAT, background: [unit()] }], NOW + 20_001, NOW + 20_002);
    assert.equal(sameView(s2.get(CHAT), s3.get(CHAT)), true);
    const s4 = applyEnvelope(s3, { chat_id: CHAT, ts: SEC + 30, units: [unit({ status: 'stalling' })] }, NOW + 30_000);
    assert.equal(sameView(s3.get(CHAT), s4.get(CHAT)), false);
  });
});

describe('bounded mount tail key', () => {
  it('ignores the ephemeral lines pinned after the conversation', () => {
    assert.equal(tailKeyOf([{ kind: 'assistant', key: 'm9' }, { kind: 'bgWork', key: 'turn:background' }, { kind: 'turnStatus', key: 'turn:status' }]), 'm9');
    assert.equal(tailKeyOf([{ kind: 'activityRow', key: 'turn:u1' }]), 'turn:u1');
    assert.equal(tailKeyOf([]), undefined);
  });
});

describe('list rows without age_s', () => {
  it('keep the start already known for that unit', () => {
    const s = applyEnvelope(empty, { chat_id: CHAT, ts: SEC, units: [{ ...unit(), age_s: 240 }] }, NOW);
    const l = applyList(s, [{ chat_id: CHAT, background: [unit()] }], NOW + 5_000, NOW + 6_000);
    assert.equal(formatElapsed(unitsOf(l, CHAT, NOW + 6_000)[0].startedLocal, NOW + 6_000), '4 min');
  });
});
