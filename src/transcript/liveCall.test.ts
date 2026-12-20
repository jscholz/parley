/**
 * @fileoverview Live voice calls in the transcript (docs/LIVE_VOICE.md
 * §Recording): a call's lines are their own rows (never turns, never
 * deduped against messages), the `live_rows` envelope places them by time,
 * and a call's card says how long it was and whether video was recorded.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { project, isLiveLineItem } from './projection.ts';
import * as store from './store.ts';
import { noteCaptureArtifact, noteLiveRows } from './artifactLive.ts';
import { callCardSubtitle, fmtCallDuration, liveLineLabel } from './liveCall.ts';
import type { ArtifactCardSpec, ChatState, ConversationItem, LiveLineSpec } from './types.ts';

const T0 = 1_797_000_000_000;

function state(partial: Partial<ChatState>): ChatState {
  return {
    durable: [], inflight: [], pendingSends: [],
    pagination: { firstId: null, hasMore: false, lastId: null, hasMoreNewer: false },
    decorations: [],
    ...partial,
  };
}
const u = (id: string, text: string, ts: number): ConversationItem => ({ id, parley_id: id, role: 'user', content: text, timestamp: ts });
const a = (id: string, text: string, ts: number): ConversationItem => ({ id, parley_id: id, role: 'assistant', content: text, timestamp: ts });
const line = (id: string, role: 'user' | 'assistant', text: string, ts: number): ConversationItem =>
  ({ id: ts, parley_id: id, role, content: text, timestamp: ts, kind: 'live', origin: 'live' } as any);

describe('project: live call lines', () => {
  it('are their own kind, in time order between the turns, never a bubble', () => {
    const s = state({ durable: [
      u('umsg_1', 'call me', T0),
      line('live_1', 'user', 'What is on tomorrow?', T0 + 1000),
      line('live_2', 'assistant', 'Let me check.', T0 + 2000),
      a('msg_1', 'Two meetings.', T0 + 3000),
    ] });
    const specs = project(s);
    assert.deepEqual(specs.map((b) => b.kind), ['user', 'liveLine', 'liveLine', 'assistant']);
    const lines = specs.filter((b) => b.kind === 'liveLine') as LiveLineSpec[];
    assert.deepEqual(lines.map((l) => [l.key, l.role, l.text]), [
      ['live_1', 'user', 'What is on tomorrow?'], ['live_2', 'assistant', 'Let me check.'],
    ]);
  });

  it('are never collapsed with a message that says the same words', () => {
    const s = state({ durable: [
      line('live_1', 'user', 'Yes.', T0),
      u('umsg_1', 'Yes.', T0 + 500),
      line('live_2', 'assistant', 'Done.', T0 + 1000),
      a('msg_1', 'Done.', T0 + 1200),
    ] });
    assert.deepEqual(project(s).map((b) => b.kind), ['liveLine', 'user', 'liveLine', 'assistant']);
  });

  it('isLiveLineItem needs both a live marker and a speaking role', () => {
    assert.equal(isLiveLineItem(line('l', 'user', 'x', T0)), true);
    assert.equal(isLiveLineItem({ ...u('x', 'y', T0), origin: 'live' } as any), true);
    assert.equal(isLiveLineItem({ id: 1, role: 'notification', kind: 'live', content: 'x' } as any), false);
    assert.equal(isLiveLineItem(u('x', 'y', T0)), false);
  });
});

describe('live_rows envelope → the store', () => {
  let chat = '';
  let n = 0;
  beforeEach(() => { chat = `parley:live-${++n}`; });

  it('inserts new rows by time into a loaded chat, ignores ones it holds', () => {
    const st = store.getState(chat);
    st.durable = [u('umsg_1', 'hi', T0 / 1000), a('msg_1', 'hello', (T0 + 10_000) / 1000)];
    const env = { rows: [
      { parley_id: 'live_a', role: 'user', content: 'between', created_at: (T0 + 5000) / 1000, origin: 'live', kind: 'live' },
      { parley_id: 'live_b', role: 'assistant', content: 'after', created_at: (T0 + 20_000) / 1000, origin: 'live', kind: 'live' },
      { parley_id: 'bad', role: 'tool', content: 'x', created_at: 1 },
    ] };
    assert.equal(noteLiveRows(chat, env), 2);
    assert.deepEqual(store.getState(chat).durable.map((d) => d.parley_id), ['umsg_1', 'live_a', 'msg_1', 'live_b']);
    assert.equal(noteLiveRows(chat, env), 0);
    assert.deepEqual(project(store.getState(chat)).map((b) => b.kind), ['user', 'liveLine', 'assistant', 'liveLine']);
  });

  it('leaves an unloaded chat, or one whose tail is not on screen, to the next page read', () => {
    assert.equal(noteLiveRows('parley:never-opened', { rows: [{ parley_id: 'l', role: 'user', content: 'x', created_at: 1 }] }), 0);
    const st = store.getState(chat);
    st.pagination = { ...st.pagination, hasMoreNewer: true };
    assert.equal(noteLiveRows(chat, { rows: [{ parley_id: 'l', role: 'user', content: 'x', created_at: 1 }] }), 0);
  });
});

describe('a live call card', () => {
  it('says how long and whether video was recorded', () => {
    assert.equal(callCardSubtitle({ live: true }), 'Live call · recording…');
    assert.equal(callCardSubtitle({ durationMs: 95_000, video: true }), 'Live call · 1:35 · with video');
    assert.equal(callCardSubtitle({ durationMs: 3_725_000, video: false }), 'Live call · 1:02:05 · audio only');
    assert.equal(callCardSubtitle({}), 'Live call');
    assert.equal(fmtCallDuration(0), '0:00');
    assert.equal(liveLineLabel('user', 'redacted'), 'You · live call');
    assert.equal(liveLineLabel('assistant', 'redacted'), 'redacted · live call');
  });

  it('a capture_changed card report carries kind, duration and video into the spec', () => {
    const chat = 'parley:card-chat';
    store.getState(chat);
    noteCaptureArtifact(chat, {
      artifact_id: 'art_0000000000aa', artifact_cause: 'created',
      capture: { id: 'cap_1_abcdef', title: 'Live call 2026-12-20', status: 'complete', started_at: T0,
        kind: 'live-call', duration_ms: 61_000, frame_count: 12 },
    });
    const spec = project(store.getState(chat)).find((b) => b.kind === 'artifact') as ArtifactCardSpec;
    assert.equal(spec.captureKind, 'live-call');
    assert.equal(spec.durationMs, 61_000);
    assert.equal(spec.video, true);
    assert.equal(spec.live, false);
  });

  it('a card row from history carries them too; a meeting card does not', () => {
    const mk = (id: string, artifact: Record<string, unknown>): ConversationItem => ({
      id: T0, role: 'notification', kind: 'artifact', parley_id: id, content: 'x', timestamp: T0,
      artifact: { doc_id: 'd', title: 't', format: 'markdown', source: 'capture', capture_id: 'cap_1_abcdef', ...artifact } as any,
    });
    const specs = project(state({ durable: [
      mk('art_0000000000a1', { capture_kind: 'live-call', duration_ms: 5000, video: false }),
      mk('art_0000000000a2', {}),
    ] })).filter((b) => b.kind === 'artifact') as ArtifactCardSpec[];
    assert.deepEqual([specs[0].captureKind, specs[0].durationMs, specs[0].video], ['live-call', 5000, false]);
    assert.deepEqual([specs[1].captureKind, specs[1].durationMs, specs[1].video], [undefined, undefined, undefined]);
  });
});
