// Background work presence — the pure decisions (src/background/model.ts):
// envelope / list → per-chat state with ordering, replay and ttl rules;
// the one-mark precedence (foreground > background > nothing, unread
// alongside); and the words the row, live line and Activity show.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEnvelope, applyList, expire, unitsOf, markFor, strongestKind, agentCount,
  formatElapsed, childMeta, liveLineText, midSentence, unitSubline, quietText, DEFAULT_TTL_S,
  type BackgroundState, type BackgroundUnit,
} from './model.ts';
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
    assert.equal(s.has(CHAT), false);
  });

  it('never walks back past a newer envelope', () => {
    const s1 = applyEnvelope(empty, { chat_id: CHAT, ts: SEC + 10, units: [unit({ status: 'stalling' })] }, NOW);
    const s2 = applyEnvelope(s1, { chat_id: CHAT, ts: SEC, units: [unit()] }, NOW + 1);
    assert.equal(s2, s1);
    assert.equal(unitsOf(s2, CHAT, NOW)[0].status, 'stalling');
  });

  it('drops a replay already past ts + ttl, keeps a fresh replay', () => {
    const old = applyEnvelope(empty, { chat_id: CHAT, ts: SEC - 120, ttl_s: 45, units: [unit()], _replay: true }, NOW);
    assert.equal(old, empty);
    const fresh = applyEnvelope(empty, { chat_id: CHAT, ts: SEC - 5, ttl_s: 45, units: [unit()], _replay: true }, NOW);
    assert.equal(unitsOf(fresh, CHAT, NOW).length, 1);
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
    assert.equal(s.has(CHAT), false);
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
  it('elapsed is coarse', () => {
    assert.equal(formatElapsed(SEC - 20, NOW), '<1 min');
    assert.equal(formatElapsed(SEC - 240, NOW), '4 min');
    assert.equal(formatElapsed(SEC - 3900, NOW), '1 h 5 min');
    assert.equal(formatElapsed(SEC - 7200, NOW), '2 h');
    assert.equal(formatElapsed(0, NOW), '');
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
    assert.equal(unitSubline(unit(), 'Tax return support', NOW), 'Tax return support · 2 agents · 4 min');
    assert.equal(unitSubline(unit({ status: 'stalling', idle_s: 180 }), 'T', NOW), 'T · 2 agents · quiet 3 min');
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
    const bg = { chatId: CHAT, units: [unit()] };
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
    const deep = project(state({ background: { chatId: CHAT, units: [unit()] },
      pagination: { firstId: 1, hasMore: true, lastId: 2, hasMoreNewer: true } }));
    assert.ok(!deep.some(s => s.kind === 'bgWork'));
  });
});
