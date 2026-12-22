/**
 * @fileoverview Artifact cards (docs/ARTIFACTS.md) through the transcript
 * pipeline's pure half: the projection (a card row is a card, not a
 * notification, and not a message) and the store's live mutations (the
 * two envelopes that add / change / move / withdraw a card between
 * pages). The DOM half is covered by the artifact-card-* smokes.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { project } from './projection.ts';
import * as store from './store.ts';
import { noteCaptureArtifact, noteDocShown } from './artifactLive.ts';
import { isDurableMessageKey } from './keys.ts';
import type { ArtifactCardSpec, ChatState, ConversationItem } from './types.ts';

const T0 = 1_797_000_000_000;

function state(partial: Partial<ChatState>): ChatState {
  return {
    durable: [], inflight: [], pendingSends: [],
    pagination: { firstId: null, hasMore: false, lastId: null, hasMoreNewer: false },
    decorations: [],
    ...partial,
  };
}
function u(id: string, text: string, ts: number): ConversationItem {
  return { id, parley_id: id, role: 'user', content: text, timestamp: ts };
}
function a(id: string, text: string, ts: number): ConversationItem {
  return { id, parley_id: id, role: 'assistant', content: text, timestamp: ts };
}
function card(id: string, ts: number, artifact: Record<string, unknown>): ConversationItem {
  return {
    id: ts, role: 'notification', kind: 'artifact', parley_id: id,
    content: `📄 **${String(artifact.title)}**`, timestamp: ts,
    artifact: { doc_id: 'd1', format: 'markdown', ...artifact } as any,
  };
}
const cards = (s: ChatState) => project(s).filter((b) => b.kind === 'artifact') as ArtifactCardSpec[];
const kinds = (s: ChatState) => project(s).map((b) => b.kind);

describe('project: an artifact row is a card', () => {
  it('renders as kind "artifact" keyed by parley_id, never as a notification', () => {
    const s = state({ durable: [
      u('umsg_1', 'show me the plan', T0),
      card('art_5b0c7e19a4d2f381', T0 + 1000, { title: 'Q3 plan', path: '/w/q3.md' }),
      a('msg_1', 'There it is.', T0 + 2000),
    ] });
    assert.deepEqual(kinds(s), ['user', 'artifact', 'assistant']);
    const c = cards(s)[0];
    assert.equal(c.key, 'art_5b0c7e19a4d2f381');
    assert.equal(c.title, 'Q3 plan');
    assert.equal(c.docId, 'd1');
    assert.equal(c.path, '/w/q3.md');
    assert.equal(c.live, false);
    // `?around=art_…` must be a fetchable key (drill, scroll anchor).
    assert.equal(isDurableMessageKey(c.key), true);
  });

  it('a row with seconds timestamps keeps the API order within a second', () => {
    const sec = T0 / 1000;
    const s = state({ durable: [
      { ...u('umsg_1', 'go', sec), timestamp: sec },
      { ...card('art_1', sec, { title: 'Doc' }), timestamp: sec, id: T0 },
      { ...a('msg_1', 'done', sec), timestamp: sec },
    ] });
    assert.deepEqual(kinds(s), ['user', 'artifact', 'assistant']);
  });

  it('carries meeting fields and the live flag', () => {
    const s = state({ durable: [card('art_m', T0, {
      title: 'Pricing review', source: 'capture', capture_id: 'cap_1', live: true,
    })] });
    const c = cards(s)[0];
    assert.equal(c.source, 'capture');
    assert.equal(c.captureId, 'cap_1');
    assert.equal(c.live, true);
  });

  it('never anchors the "New" divider', () => {
    const s = state({
      unreadFrom: T0 + 500,
      durable: [
        a('msg_0', 'earlier', T0),
        card('art_1', T0 + 1000, { title: 'Doc' }),
        a('msg_1', 'the unread reply', T0 + 2000),
      ],
    });
    assert.deepEqual(kinds(s), ['assistant', 'artifact', 'unreadDivider', 'assistant']);
    // A card alone after the pointer: no divider at all.
    const only = state({ unreadFrom: T0 + 500, durable: [a('msg_0', 'earlier', T0), card('art_1', T0 + 1000, { title: 'Doc' })] });
    assert.deepEqual(kinds(only), ['assistant', 'artifact']);
  });

  it('does not count as the agent having spoken (no thinking placeholder on turn 1)', () => {
    const now = Date.now();
    const base = {
      durable: [card('art_1', now - 5000, { title: 'Doc' })],
      pendingSends: [{ messageId: 'umsg_9', text: 'hello', sentAt: now }],
    };
    assert.equal(project(state(base)).some((b) => b.key.startsWith('pending:turn:')), false);
    // Control: with a real agent row the placeholder does appear.
    const withReply = state({ ...base, durable: [a('msg_0', 'hi', now - 9000), ...base.durable] });
    assert.equal(project(withReply).some((b) => b.key.startsWith('pending:turn:')), true);
  });

  it('a card after the live user message does not answer the turn', () => {
    const now = Date.now();
    const s = state({
      durable: [a('msg_0', 'hi', now - 9000)],
      pendingSends: [{ messageId: 'umsg_9', text: 'show it', sentAt: now }],
      inflight: [{ type: 'doc_show', chat_id: 'c', title: 'Doc', content: '', artifact_id: 'art_1', artifact_new: true }],
    });
    const out = project(s);
    assert.equal(out.some((b) => b.key === 'pending:turn:umsg_9'), true);
    assert.equal(out.filter((b) => b.kind === 'artifact').length, 1);
  });

  it('an unknown future format and a row without the artifact object still make a card', () => {
    const s = state({ durable: [
      card('art_f', T0, { title: 'Model', format: 'usdz-scene' }),
      { id: T0 + 1, role: 'notification', kind: 'artifact', parley_id: 'art_bare', content: '📄 **Bare title**', timestamp: T0 + 1 },
    ] });
    const [f, bare] = cards(s);
    assert.equal(f.format, 'usdz-scene');
    assert.equal(bare.title, 'Bare title');
    assert.equal(bare.docId, '');
  });

  it('a plain notification row is still a notification', () => {
    const s = state({ durable: [{ id: 1, role: 'notification', kind: 'cron', parley_id: 'notif_1', content: 'tick', timestamp: T0 }] });
    assert.deepEqual(kinds(s), ['notification']);
  });
});

describe('project: a live doc_show card rides inflight', () => {
  it('sits after the user message and the tool call, before the reply', () => {
    const s = state({
      durable: [u('umsg_0', 'earlier', T0), a('msg_0', 'ok', T0 + 1000)],
      inflight: [
        { type: 'user_message', chat_id: 'c', message_id: 'umsg_1', text: 'show the plan' },
        { type: 'tool_call', chat_id: 'c', call_id: 'c1', tool_name: 'display_doc', args: {} },
        { type: 'doc_show', chat_id: 'c', title: 'Q3 plan', content: '', format: 'markdown', doc_id: 'd1', artifact_id: 'art_1', artifact_new: true },
        { type: 'reply_delta', chat_id: 'c', message_id: 'msg_1', text: 'Here.' },
      ] as any,
    });
    const order = project(s).map((b) => b.kind === 'user' || b.kind === 'assistant' || b.kind === 'artifact' ? b.key : b.kind);
    assert.deepEqual(order.filter((k) => k !== 'turnStatus'), ['umsg_0', 'msg_0', 'umsg_1', 'art_1', 'msg_1', 'activityRow']);
  });

  it('durable owns a card it holds: the inflight twin adds nothing', () => {
    const s = state({
      durable: [card('art_1', T0, { title: 'Q3 plan' })],
      inflight: [{ type: 'doc_show', chat_id: 'c', title: 'Q3 plan (stale)', content: '', artifact_id: 'art_1', artifact_new: true }],
    });
    assert.equal(cards(s).length, 1);
    assert.equal(cards(s)[0].title, 'Q3 plan');
  });

  it('a doc_show without artifact_id makes no card (agent keeps none)', () => {
    const s = state({ inflight: [{ type: 'doc_show', chat_id: 'c', title: 'Doc', content: '' }] });
    assert.equal(cards(s).length, 0);
  });
});

describe('store: live artifact cards', () => {
  let chat = '';
  let n = 0;
  beforeEach(() => { chat = `chat-${++n}`; });
  const showEnv = (over: Record<string, unknown> = {}) => ({
    type: 'doc_show', chat_id: chat, title: 'Q3 plan', content: '# big', format: 'markdown',
    path: '/w/q3.md', doc_id: 'd1', displayed_at: T0 + 5000, artifact_id: 'art_1', artifact_new: true, ...over,
  });

  it('artifact_new inserts exactly one card; the same envelope again adds none', () => {
    store.setDurable(chat, [u('umsg_0', 'hi', T0), a('msg_0', 'yo', T0 + 1000)], { firstId: null, hasMore: false });
    assert.equal(noteDocShown(chat, showEnv()), 'inserted');
    assert.equal(noteDocShown(chat, showEnv()), 'updated');
    const st = store.getState(chat);
    assert.equal(cards(st).length, 1);
    // The slim envelope, not the document body.
    assert.equal((st.inflight[0] as any).content, '');
  });

  it('artifact_new:false updates a held card and ignores an unknown one', () => {
    store.setDurable(chat, [u('umsg_0', 'hi', T0), card('art_1', T0 + 1000, { title: 'Old title' })], { firstId: null, hasMore: false });
    assert.equal(noteDocShown(chat, showEnv({ artifact_new: false, title: 'New title' })), 'updated');
    assert.equal(cards(store.getState(chat))[0].title, 'New title');
    assert.equal(noteDocShown(chat, showEnv({ artifact_new: false, artifact_id: 'art_unknown' })), 'ignored');
    assert.equal(cards(store.getState(chat)).length, 1);
  });

  it('the durable page that carries the card takes it over (no twin, inflight drained)', () => {
    store.setDurable(chat, [u('umsg_0', 'hi', T0)], { firstId: null, hasMore: false });
    noteDocShown(chat, showEnv());
    store.mergeTailRefresh(chat, [u('umsg_0', 'hi', T0), card('art_1', T0 + 5000, { title: 'Q3 plan' })], { firstId: null, hasMore: false });
    const st = store.getState(chat);
    assert.equal(st.inflight.length, 0);
    assert.equal(cards(st).length, 1);
  });

  it('a page fetched before the showing does not take the card away', () => {
    store.setDurable(chat, [u('umsg_0', 'hi', T0)], { firstId: null, hasMore: false });
    noteDocShown(chat, showEnv());
    store.mergeTailRefresh(chat, [u('umsg_0', 'hi', T0)], { firstId: null, hasMore: false });
    assert.equal(cards(store.getState(chat)).length, 1);
    // …nor does the agent's turn-buffer snapshot, which never holds cards.
    store.mergeTurnSnapshot(chat, [{ type: 'user_message', chat_id: chat, message_id: 'umsg_1', text: 'next' }]);
    assert.equal(cards(store.getState(chat)).length, 1);
  });

  it('a meeting: created → live card; updated → final in place; same key throughout', () => {
    store.setDurable(chat, [u('umsg_0', 'hi', T0)], { firstId: null, hasMore: false });
    const cap = { id: 'cap_1', title: 'Pricing review', linked_chat: chat, status: 'recording', started_at: T0 + 60_000 };
    noteCaptureArtifact(chat, { type: 'capture_changed', kind: 'artifact', chat_id: chat, artifact_id: 'art_m', artifact_cause: 'created', capture: cap });
    let c = cards(store.getState(chat));
    assert.equal(c.length, 1);
    assert.deepEqual([c[0].key, c[0].live, c[0].captureId, c[0].source], ['art_m', true, 'cap_1', 'capture']);
    // A transcript push refreshes it (title carries the "(live)" suffix on the doc, never on the card).
    noteDocShown(chat, { type: 'doc_show', chat_id: chat, title: 'Pricing review (live)', content: '…', format: 'markdown',
      path: '/c/cap_1/transcript.md', doc_id: 'dm', source: 'capture', capture_id: 'cap_1', live: true,
      started_at: T0 + 60_000, artifact_id: 'art_m', artifact_new: false });
    c = cards(store.getState(chat));
    assert.deepEqual([c.length, c[0].title, c[0].docId, c[0].live], [1, 'Pricing review', 'dm', true]);
    noteCaptureArtifact(chat, { type: 'capture_changed', kind: 'artifact', chat_id: chat, artifact_id: 'art_m', artifact_cause: 'updated',
      capture: { ...cap, status: 'complete', title: 'Pricing review — decisions' } });
    c = cards(store.getState(chat));
    assert.deepEqual([c.length, c[0].key, c[0].title, c[0].live, c[0].docId], [1, 'art_m', 'Pricing review — decisions', false, 'dm']);
  });

  it('"updated" for a card that is not loaded inserts nothing', () => {
    store.setDurable(chat, [u('umsg_0', 'hi', T0)], { firstId: 5, hasMore: true });
    noteCaptureArtifact(chat, { type: 'capture_changed', kind: 'artifact', chat_id: chat, artifact_id: 'art_m', artifact_cause: 'updated',
      capture: { id: 'cap_1', title: 'M', status: 'complete', started_at: T0 - 1 } });
    assert.equal(cards(store.getState(chat)).length, 0);
  });

  it('moved: leaves the previous chat, appears in the new one; removed: gone; restored: back at its time', () => {
    const other = `${chat}-b`;
    const rows = [u('umsg_0', 'hi', T0), card('art_m', T0 + 1000, { title: 'M', source: 'capture', capture_id: 'cap_1', live: false }), a('msg_0', 'later', T0 + 9000)];
    store.setDurable(chat, rows, { firstId: null, hasMore: false });
    store.setDurable(other, [u('umsg_b', 'other chat', T0 - 5000), a('msg_b', 'reply', T0 + 20_000)], { firstId: null, hasMore: false });
    const cap = { id: 'cap_1', title: 'M', status: 'complete', started_at: T0 + 1000 };
    noteCaptureArtifact(other, { type: 'capture_changed', kind: 'artifact', chat_id: other, previous_chat_id: chat, artifact_id: 'art_m', artifact_cause: 'moved', capture: cap });
    assert.equal(cards(store.getState(chat)).length, 0);
    // In the new chat it sits at the meeting's time — between the two rows.
    assert.deepEqual(project(store.getState(other)).map((b) => b.key), ['umsg_b', 'art_m', 'msg_b']);
    noteCaptureArtifact(other, { type: 'capture_changed', kind: 'artifact', chat_id: other, artifact_id: 'art_m', artifact_cause: 'removed', capture: cap });
    assert.equal(cards(store.getState(other)).length, 0);
    noteCaptureArtifact(other, { type: 'capture_changed', kind: 'artifact', chat_id: other, artifact_id: 'art_m', artifact_cause: 'restored', capture: cap });
    assert.deepEqual(project(store.getState(other)).map((b) => b.key), ['umsg_b', 'art_m', 'msg_b']);
  });

  it('a card older than everything loaded, with more history to page, is left to the page', () => {
    store.setDurable(chat, [u('umsg_0', 'hi', T0), a('msg_0', 'yo', T0 + 1000)], { firstId: 7, hasMore: true });
    noteCaptureArtifact(chat, { type: 'capture_changed', kind: 'artifact', chat_id: chat, artifact_id: 'art_old', artifact_cause: 'restored',
      capture: { id: 'cap_0', title: 'Old', status: 'complete', started_at: T0 - 86_400_000 } });
    assert.equal(cards(store.getState(chat)).length, 0);
  });

  it('a floating jump window (tail not loaded) takes no live card', () => {
    store.setDurable(chat, [u('umsg_0', 'hi', T0)], { firstId: 1, hasMore: true, lastId: 2, hasMoreNewer: true });
    assert.equal(noteDocShown(chat, showEnv()), 'ignored');
  });
});
