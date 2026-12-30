/**
 * @fileoverview Tests for the shared session filter parser/applier.
 * Run with: npm test (uses node --test --experimental-strip-types).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuery, applyFilter, applyLens, unreadLensTotal, matchSession, displayLabel } from '../src/sessionFilter.ts';

const sessions = [
  { id: 'parley-main', title: 'Project Hermes', snippet: 'migration plan', source: 'api_server' },
  { id: 'wa-2026-04-20-jane', title: 'WhatsApp: Jane', snippet: 'lunch tomorrow', source: 'whatsapp' },
  { id: 'tg-bob', title: null, snippet: 'standup notes', source: 'telegram' },
  { id: 'cli-debug', title: 'Debug session', snippet: 'log inspection', source: 'cli' },
  { id: 'parley-1234', title: 'Trip to Paris', snippet: 'flights and hotels', source: 'api_server' },
];

describe('sessionFilter.parseQuery', () => {
  it('returns empty query for empty input', () => {
    const q = parseQuery('');
    assert.equal(q.raw, '');
    assert.deepEqual(q.terms, []);
    assert.deepEqual(q.globs, []);
  });

  it('tokenizes plain whitespace-separated terms', () => {
    const q = parseQuery('hermes plan');
    assert.deepEqual(q.terms, ['hermes', 'plan']);
    assert.deepEqual(q.globs, []);
  });

  it('classifies tokens with * or ? as globs', () => {
    const q = parseQuery('foo* bar?baz plain');
    assert.deepEqual(q.terms, ['plain']);
    assert.deepEqual(q.globs, ['foo*', 'bar?baz']);
  });

  it('tolerates reserved field prefixes by stripping them', () => {
    // source:whatsapp → 'whatsapp' as a regular term (no field-aware
    // matching yet; the tolerance prevents user-typed prefixes from
    // crashing or filtering to zero).
    const q = parseQuery('source:whatsapp Jane');
    assert.deepEqual(q.terms, ['whatsapp', 'Jane']);
  });

  it('drops empty-value reserved-prefix tokens', () => {
    const q = parseQuery('source: jane');
    assert.deepEqual(q.terms, ['jane']);
  });
});

describe('sessionFilter.applyFilter', () => {
  it('empty query passes through all sessions', () => {
    const out = applyFilter(sessions, parseQuery(''));
    assert.equal(out.length, sessions.length);
  });

  it('single term substring matches the visible label', () => {
    const out = applyFilter(sessions, parseQuery('paris'));
    assert.equal(out.length, 1);
    assert.equal(out[0].id, 'parley-1234');
  });

  it('multi-term query AND-matches across label + source chip', () => {
    // 'whatsapp' hits source, 'jane' hits title — both must match.
    const out = applyFilter(sessions, parseQuery('whatsapp jane'));
    assert.equal(out.length, 1);
    assert.equal(out[0].id, 'wa-2026-04-20-jane');
  });

  it('glob with * matches the visible label', () => {
    const out = applyFilter(sessions, parseQuery('trip*paris'));
    assert.equal(out.length, 1);
    assert.equal(out[0].id, 'parley-1234');
  });

  it('hidden fields never produce a text match (2026-09-12 redesign)', () => {
    // Every row here has a title, so the snippet is not rendered — a
    // term that only appears in the snippet must NOT match. regression case:
    // "why is there a hit without a string match?"
    assert.deepEqual(applyFilter(sessions, parseQuery('flights')), []);
    assert.deepEqual(applyFilter(sessions, parseQuery('migration')), []);
    // Nor does a glob over the (hidden) chat id when a title is shown.
    assert.deepEqual(applyFilter(sessions, parseQuery('parley-*')), []);
  });

  it('displayLabel mirrors the drawer: title, else snippet, else id', () => {
    assert.equal(displayLabel(sessions[0]), 'Project Hermes');
    assert.equal(displayLabel(sessions[2]), 'standup notes');
    assert.equal(displayLabel({ id: 'raw-only', title: null, snippet: null }), 'raw-only');
  });

  it('matchSession reports why a row matched', () => {
    assert.equal(matchSession(sessions[4], parseQuery('paris')), 'title');
    assert.equal(matchSession(sessions[4], parseQuery('flights')), null);
    // A lone id-shaped token matches the chat id even though a title is
    // shown — but it is labelled as an id match, not a text match.
    assert.equal(matchSession(sessions[4], parseQuery('1234')), 'id');
    // Two tokens are never an id fragment.
    assert.equal(matchSession(sessions[4], parseQuery('parley 1234')), null);
    // Empty query passes everything.
    assert.equal(matchSession(sessions[0], parseQuery('')), 'title');
  });

  it('case-insensitive', () => {
    const out = applyFilter(sessions, parseQuery('HERMES'));
    assert.equal(out.length, 1);
    assert.equal(out[0].id, 'parley-main');
  });

  it('no-match returns empty array', () => {
    const out = applyFilter(sessions, parseQuery('zzzzznevergonnamatch'));
    assert.deepEqual(out, []);
  });

  it('handles missing optional fields without crashing', () => {
    // tg-bob has title=null. Searching for 'standup' (in snippet) still hits.
    const out = applyFilter(sessions, parseQuery('standup'));
    assert.equal(out.length, 1);
    assert.equal(out[0].id, 'tg-bob');
  });

  it('combined term + glob both required', () => {
    // 'tr*p' matches Trip; 'paris' narrows to the same row; 'london' kills it.
    const out = applyFilter(sessions, parseQuery('tr*p paris'));
    assert.equal(out.length, 1);
    assert.equal(out[0].id, 'parley-1234');
    assert.deepEqual(applyFilter(sessions, parseQuery('tr*p london')), []);
  });

  it('matches raw hermes session ids via sessionIds', () => {
    // Regression: the row's own id is the parley:<uuid>
    // chat id, so pasting a raw hermes session id (incl. a rotated
    // child's) matched nothing. sessionIds carries the space-joined
    // raw ids from the backend listing.
    const rows = [
      { id: 'parley:c31cd523', title: 'Investor Call', snippet: '', source: 'parley',
        sessionIds: '20260601_120000_aaaaaa 20260611_223425_98bd2b' },
      { id: 'parley:other', title: 'Other', snippet: '', source: 'parley',
        sessionIds: '20260530_090000_cccccc' },
    ];
    const out = applyFilter(rows, parseQuery('20260611_223425_98bd2b'));
    assert.equal(out.length, 1);
    assert.equal(out[0].id, 'parley:c31cd523');
    assert.equal(matchSession(rows[0], parseQuery('20260611_223425_98bd2b')), 'id');
    // Fragment matches too (substring semantics).
    const frag = applyFilter(rows, parseQuery('98bd2b'));
    assert.equal(frag.length, 1);
    assert.equal(frag[0].id, 'parley:c31cd523');
    // Rows without sessionIds still work.
    const none = applyFilter([{ id: 'x', title: 't', snippet: null, source: 's' }],
      parseQuery('98bd2b'));
    assert.deepEqual(none, []);
  });
});

describe('sessionFilter.applyLens (drawer chips, 2026-10-20)', () => {
  const rows = [
    { id: 'a', title: 'Standup', snippet: null, source: 'api_server' },
    { id: 'b', title: 'Notes', snippet: null, source: 'api_server' },
    { id: 'c', title: 'Retro', snippet: null, source: 'api_server' },
    { title: 'ghost', snippet: null, source: 'api_server' },
  ];
  const probes = {
    hasRec: (id: string) => id === 'a' || id === 'c',
    isUnread: (id: string) => id === 'b',
    hasDraft: (id: string) => id === 'c',
  };
  it('all → pass-through, order kept', () => {
    assert.deepEqual(applyLens(rows, 'all', probes), rows);
  });
  it('meetings / unread / drafts narrow, preserving recency order', () => {
    assert.deepEqual(applyLens(rows, 'meetings', probes).map((r: any) => r.id), ['a', 'c']);
    assert.deepEqual(applyLens(rows, 'unread', probes).map((r: any) => r.id), ['b']);
    assert.deepEqual(applyLens(rows, 'drafts', probes).map((r: any) => r.id), ['c']);
  });
  it('unread lens keeps a chat you just read (keep probe)', () => {
    const out = applyLens(rows, 'unread', { ...probes, isUnread: () => false, keep: (id: string) => id === 'b' });
    assert.deepEqual(out.map((r: any) => r.id), ['b']);
  });
  it('stacks with the text filter', () => {
    const out = applyLens(applyFilter(rows, parseQuery('re')), 'meetings', probes);
    assert.ok(out.every((r: any) => probes.hasRec(r.id)));
  });
});

describe('unreadLensTotal — the Unread chip counts messages, not chats', () => {
  const counts: Record<string, number> = { a: 12, b: 0, c: 1, d: 6 };
  const unreadFor = (id: string) => counts[id] ?? 0;
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }] as any[];
  it('is the sum of the per-row numbers (3 unread chats, 19 messages → 19)', () => {
    assert.equal(unreadLensTotal(rows, unreadFor), 19);
  });
  it('a chat merely marked unread contributes its accessor value (1)', () => {
    assert.equal(unreadLensTotal([{ id: 'c' }] as any[], unreadFor), 1);
  });
  it('zero when nothing is unread (chip hides its count)', () => {
    assert.equal(unreadLensTotal(rows, () => 0), 0);
    assert.equal(unreadLensTotal([], unreadFor), 0);
  });
  it('counts a duplicated row once and skips rows without an id', () => {
    assert.equal(unreadLensTotal([{ id: 'a' }, { id: 'a' }, { title: 'x' }] as any[], unreadFor), 12);
  });
});
