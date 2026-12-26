/**
 * @fileoverview Live voice calls in the transcript (docs/LIVE_VOICE.md
 * §Recording): a call's lines are their own rows (never turns, never
 * deduped against messages), the `live_rows` envelope places them by time,
 * and a call's card says how long it was and whether video was recorded.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { project, isLiveLineItem } from './projection.ts';
import { handleUserMessage } from '../backendEvents.ts';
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
  it('are their own kind, in time order between the turns, independent of turn tracking', () => {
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

  it('keeps spoken lines before a hand-over through a stale cache paint and history confirmation', () => {
    const seed = a('msg_seed', 'ready', T0);
    const page = { firstId: 1, hasMore: false };
    store.setDurable(chat, [seed], page);
    noteLiveRows(chat, { rows: [
      { parley_id: 'live_a', item_id: 'item_a', role: 'user', content: 'Tomorrow?', created_at: T0 / 1000 + 1 },
    ] });
    const echo = { type: 'user_message', chat_id: chat, message_id: 'umsg_call', origin: 'live_ask', text: 'Check' } as const;
    store.appendInflight(chat, echo);
    const keys = () => project(store.getState(chat)).map(b => b.key);
    const expected = ['msg_seed', 'live_a', 'ask:umsg_call'];
    assert.deepEqual(keys(), expected);
    store.mergeTailRefresh(chat, [seed], page);
    assert.deepEqual(keys(), expected);
    const confirmed = line('live_a', 'user', 'Tomorrow?', T0 + 1000);
    const ask = { ...u('umsg_call', 'Check', T0 + 2000), origin: 'live_ask' };
    store.mergeTailRefresh(chat, [seed, confirmed, ask], page);
    assert.deepEqual(keys(), expected);
    assert.equal(store.getState(chat).durable[1], confirmed);
    store.mergeTailRefresh(chat, [seed, ask], page);
    assert.deepEqual(keys(), ['msg_seed', 'ask:umsg_call']);
  });

  it('ignores blank lines and keeps a spoken "You" without validation metadata', () => {
    const st = store.getState(chat);
    const row = { parley_id: 'live_1', role: 'user', created_at: T0 / 1000 };
    for (const content of ['', '  ']) {
      assert.equal(noteLiveRows(chat, { rows: [{ ...row, content }] }), 0);
    }
    assert.equal(noteLiveRows(chat, { rows: [{ ...row, content: 'You' }] }), 1);
    assert.deepEqual(project(st).map(r => r.key), ['live_1']);
    assert.deepEqual(project(state({ durable: [
      line('spoken', 'user', 'You', T0), line('silent', 'assistant', ' ', T0), u('typed', 'You', T0),
    ] })).map(r => r.key), ['spoken', 'typed']);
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
    assert.equal(callCardSubtitle({ durationMs: 3_725_000, video: false }), 'Live call · 1:02:05');
    assert.equal(callCardSubtitle({}), 'Live call');
    assert.equal(fmtCallDuration(0), '0:00');
    assert.equal(liveLineLabel('user'), 'You');
    assert.equal(liveLineLabel('assistant'), 'Agent');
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

  it('a text call updates in place without synthesizing a document showing', () => {
    const chat = 'parley:call-text';
    const capture = { id: 'cap_1_abcdef', title: 'Call', started_at: T0, kind: 'live-call', text_only: true };
    for (const status of ['recording', 'complete']) {
      noteCaptureArtifact(chat, {
        artifact_id: 'art_0000000000ac', artifact_cause: status === 'recording' ? 'created' : 'updated',
        capture: { ...capture, status, duration_ms: 65000 },
      });
    }
    const st = store.getState(chat);
    assert.ok(!st.inflight.some((e) => e.type === 'doc_show'));
    const cards = project(st).filter((b) => b.kind === 'artifact') as ArtifactCardSpec[];
    assert.deepEqual(cards.map(callCardSubtitle), ['Live call · 1:05 · text only']);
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

describe('live #2: a call in progress, lines in arrival order around the card and agent turns', () => {
  it('lines go after the call card and after an ask_agent reply, not above them', () => {
    const chat = 'parley:live-order';
    const st = store.getState(chat);
    st.durable = [u('umsg_0', 'earlier', (T0 - 60_000) / 1000), a('msg_0', 'earlier reply', (T0 - 50_000) / 1000)];
    // The call starts: its card arrives at the tail (inflight).
    noteCaptureArtifact(chat, {
      artifact_id: 'art_0000000000c1', artifact_cause: 'created',
      capture: { id: 'cap_1_abcdef', title: 'Live call', status: 'recording', started_at: T0, kind: 'live-call' },
    });
    const row = (id: string, role: string, content: string, ms: number) =>
      ({ parley_id: id, role, content, created_at: ms / 1000, origin: 'live', kind: 'live' });
    noteLiveRows(chat, { rows: [row('live_1', 'user', 'What is on tomorrow?', T0 + 1000), row('live_2', 'assistant', 'Let me ask.', T0 + 2000)] });
    // The model asks the agent: an ordinary turn, inflight.
    store.appendInflight(chat, { type: 'user_message', chat_id: chat, message_id: 'umsg_9', text: 'What is on tomorrow?' } as any);
    store.appendInflight(chat, { type: 'reply_delta', chat_id: chat, message_id: 'msg_9', text: 'Two meetings.' } as any);
    store.appendInflight(chat, { type: 'reply_final', chat_id: chat, message_id: 'msg_9' } as any);
    noteLiveRows(chat, { rows: [row('live_3', 'assistant', 'You have two meetings.', T0 + 9000)] });
    const kinds = project(store.getState(chat)).map((b) => (b.kind === 'liveLine' ? `line:${(b as LiveLineSpec).text}` : b.kind));
    assert.deepEqual(kinds, [
      'user', 'assistant',                                   // history
      'artifact',                                            // the call's card…
      'line:What is on tomorrow?', 'line:Let me ask.',       // …then what was said…
      'user', 'assistant',                                   // …the agent turn…
      'line:You have two meetings.',                         // …and what followed it
    ]);
    // A line again (a retried envelope) is not drawn twice.
    assert.equal(noteLiveRows(chat, { rows: [row('live_3', 'assistant', 'You have two meetings.', T0 + 9000)] }), 0);
  });

  it('a durable page that holds the lines takes them over from inflight', () => {
    const chat = 'parley:live-confirm';
    const st = store.getState(chat);
    st.durable = [u('umsg_0', 'earlier', (T0 - 60_000) / 1000)];
    store.appendInflight(chat, { type: 'user_message', chat_id: chat, message_id: 'umsg_9', text: 'q' } as any);
    noteLiveRows(chat, { rows: [{ parley_id: 'live_9', role: 'user', content: 'tail line', created_at: (T0 + 1000) / 1000, origin: 'live', kind: 'live' }] });
    assert.ok(store.getState(chat).inflight.some((e) => e.type === 'live_rows'));
    store.setDurable(chat, [u('umsg_0', 'earlier', (T0 - 60_000) / 1000), line('live_9', 'user', 'tail line', (T0 + 1000) / 1000)],
      { firstId: null, hasMore: false, lastId: null, hasMoreNewer: false } as any);
    const lines = project(store.getState(chat)).filter((b) => b.kind === 'liveLine');
    assert.equal(lines.length, 1);
  });
});

import { liveAskView, liveAskSections, liveAskSummary, liveReplyView } from './liveCall.ts';

describe('a live call asking the agent (origin live_ask)', () => {
  it('shows the request; the digest is the context behind it', () => {
    const text = '[Live call, the last things said (most recent last)]\nVoice: hear you.\nUser: Hey I\'m gonna do a quick audio test\n\n[Request from the live call]\nWhat is on my calendar tomorrow?';
    assert.deepEqual(liveAskView(text), {
      request: 'What is on my calendar tomorrow?',
      context: ['Voice: hear you.', 'User: Hey I\'m gonna do a quick audio test'],
    });
    assert.deepEqual(liveAskView('[voice] [Live call, the last things said]\nUser: x\n\n[Request from the live call]\nbook it'), { request: 'book it', context: ['User: x'] },
      'an older turn tagged [voice] reads the same');
    assert.deepEqual(liveAskView('book it'), { request: 'book it', context: [] }, 'no digest: all request');
    assert.equal(liveAskSummary(liveAskView('book it')), 'Asked the agent: book it');
  });
});

describe('live call verification', () => {
  const question = 'Describe the bathroom tiles.';
  const prompt = '[Live call, the last things said (most recent last)]\nUser: Can you see me?\nVoice: Yes, I can see you.\n\n'
    + '[Request from the live call]\n' + question
    + '\n\nThe voice model has already answered the person: "They are white."\n\n'
    + 'Write two lines in the content field. Give a correction starting with "Actually," or "Not quite,".'
    + '\n[Image attached at: /path/frame.jpg]\n[screenshot]\n[Image attached at: /path/frame2.jpg]\n[screenshot]';
  const ask = { ...u('umsg_check', prompt, T0 + 2000), origin: 'live_ask' };

  it('keeps both vision steps and the answer inside one check', () => {
    const steps = [1, 2].flatMap(i => [
      a('msg_empty' + i, '', T0 + 2100 + i * 10),
      { id: i, role: 'tool' as const, content: 'frame ' + i, tool_name: 'vision_analyze',
        tool_call_id: 'tool' + i, timestamp: T0 + 2101 + i * 10 },
    ]);
    const rows = project(state({ durable: [ask, ...steps,
      a('msg_done', 'White tiles.\nConfirmed', T0 + 3000), u('umsg_next', 'Next', T0 + 4000)] }));
    assert.deepEqual(rows.map(r => r.kind), ['activityRow', 'user']);
    assert.ok(rows[0].kind === 'activityRow');
    assert.deepEqual(rows[0].tools.map(t => t.result), ['frame 1', 'frame 2']);
    assert.equal(rows[0].liveAsk?.answer, 'White tiles.');
  });

  it('keeps only the question, digest, voiced answer and picture count', () => {
    const view = liveAskView(prompt);
    assert.deepEqual(view, { request: question, context: ['User: Can you see me?', 'Voice: Yes, I can see you.'],
      pictures: 2, voicedAnswer: 'They are white.' });
    assert.equal(liveAskSummary(view), 'Agent checked: ' + question);
  });

  it('folds a confirmation into the activity and marks the matching earlier voice', () => {
    const rows = project(state({ durable: [
      line('live_a', 'assistant', '“They  are\nwhite.”', T0),
      line('live_b', 'assistant', 'Anything else?', T0 + 1000),
      ask, a('msg_check', 'White tiles.\n confirmed!  \n', T0 + 3000),
    ] }));
    assert.deepEqual(rows.map(r => r.kind), ['liveLine', 'activityRow', 'liveLine']);
    assert.ok(rows[0].kind === 'liveLine' && rows[2].kind === 'liveLine' && rows[1].kind === 'activityRow');
    assert.equal(rows[0].verdict?.kind, 'confirmed');
    assert.equal(rows[2].verdict, undefined);
    assert.equal(rows[1].liveAsk?.answer, 'White tiles.');
    assert.equal(rows[1].liveAsk?.verdict?.kind, 'confirmed');
  });

  it('falls back to the nearest voice for a correction', () => {
    const correction = 'Actually, they are grey slate.';
    const rows = project(state({ durable: [
      line('live_a', 'assistant', 'White.', T0), ask, a('msg_check', 'Grey slate.\n' + correction, T0 + 3000),
    ] }));
    assert.ok(rows[0].kind === 'liveLine' && rows[1].kind === 'activityRow');
    assert.deepEqual(rows[0].verdict, { kind: 'corrected', correction });
    assert.deepEqual(rows[1].liveAsk?.verdict, rows[0].verdict);
    assert.equal(rows[1].liveAsk?.answer, 'Grey slate.');
    assert.equal(liveReplyView('No.\nNot quite, slate.').verdict?.kind, 'corrected');
  });

  it('keeps the same spoken and ask keys through lifecycle, snapshot and history', () => {
    const chat = 'parley:live-ask-stream';
    const st = store.getState(chat);
    const echo = { type: 'user_message' as const, chat_id: chat, message_id: 'umsg_check', text: prompt };
    const spoken = line('live_a', 'assistant', 'They are white.', T0);
    handleUserMessage({ conversation: chat, messageId: echo.message_id, text: echo.text, origin: 'live_ask' });
    const keys = () => project(st).filter(r => r.kind === 'activityRow' || r.kind === 'user' || r.kind === 'liveLine')
      .map(r => [r.kind, r.key]);
    const handover = ['activityRow', 'ask:umsg_check'];
    assert.deepEqual(keys(), [handover]);
    store.noteTurnStart(chat, 'turn1', echo.message_id);
    store.insertLiveRows(chat, [spoken]);
    store.mergeTurnSnapshot(chat, [echo]); // the turn buffer lacks origin
    assert.deepEqual(keys(), [['liveLine', 'live_a'], handover]);
    store.appendInflight(chat, { type: 'reply_final', chat_id: chat, message_id: 'msg_check' });
    const reply = a('msg_check', 'White.\nCONFIRMED', T0 + 3000);
    store.setDurable(chat, [ask, reply], st.pagination);
    assert.deepEqual(keys(), [['liveLine', 'live_a'], handover]);
    store.setDurable(chat, [spoken, ask, reply], st.pagination);
    assert.deepEqual(keys(), [['liveLine', 'live_a'], handover]);
  });

  it('does not create a pending reply bubble for a delegation', () => {
    const rows = project(state({
      durable: [a('msg_seed', 'Ready', T0)],
      inflight: [{ type: 'user_message', chat_id: 'call', message_id: 'umsg_job', origin: 'live_ask', text: 'book it' }],
    }));
    assert.deepEqual(rows.map(r => r.key), ['msg_seed', 'ask:umsg_job']);
  });

  it('waits for a final before marking an inflight verification', () => {
    const s = state({ durable: [line('live_a', 'assistant', 'They are white.', T0)],
      inflight: [
        { type: 'user_message', chat_id: 'call', message_id: 'umsg_check', origin: 'live_ask', text: prompt },
        { type: 'tool_call', chat_id: 'call', call_id: 'vision', tool_name: 'vision_analyze', args: {} },
        { type: 'reply_delta', chat_id: 'call', message_id: 'msg_check', text: 'White.\nCONFIRMED' },
      ] as ChatState['inflight'] });
    const partial = project(s);
    assert.ok(partial[0].kind === 'liveLine' && !partial[0].verdict);
    assert.ok(partial[1].kind === 'activityRow' && partial[1].liveAsk?.answer === 'White.\nCONFIRMED');
    assert.equal(partial[1].tools[0].name, 'vision_analyze');
    assert.equal(partial.filter(row => row.kind === 'activityRow').length, 1);
    assert.ok(!partial.some(row => row.kind === 'assistant'));
    s.inflight.push({ type: 'reply_final', chat_id: 'call', message_id: 'msg_check' });
    const final = project(s);
    assert.ok(final[0].kind === 'liveLine' && final[0].verdict?.kind === 'confirmed');
  });

  it('leaves a delegated answer in chat and preserves unknown text', () => {
    const garbage = '???\nThe voice model has already answered the person: "unfinished';
    const rows = project(state({ durable: [{ ...ask, content: garbage }, a('msg_job', 'Done.', T0 + 3000)] }));
    assert.deepEqual(rows.map(r => r.kind), ['activityRow', 'assistant']);
    assert.ok(rows[0].kind === 'activityRow');
    assert.equal(rows[0].liveAsk?.request, garbage);
    assert.equal(rows[0].liveAsk?.answer, 'Done.');
    assert.deepEqual(liveReplyView('CONFIRMED\n???'), { answer: 'CONFIRMED\n???' });
    assert.deepEqual(liveAskView(''), { request: '', context: [] });
  });
});

describe('data channel speech', () => {
  it('hides unheard interruptions, orders local speech by time and drops it at hang-up', () => {
    const chat = 'speech-drop';
    const st = store.getState(chat);
    store.setDurable(chat, [u('umsg_next', 'Later', T0 + 60000)], st.pagination);
    store.receiveSpeech(chat, 'silent', 'a', { role: 'assistant', text: 'queued', is_final: false }, T0, false);
    store.tickSpeech(chat, T0 + 100, false, true);
    store.receiveSpeech(chat, 'local', 'b', { role: 'user', text: 'Earlier', is_final: true }, T0, false);
    assert.deepEqual(project(st).map(r => r.key), ['local', 'umsg_next']);
    store.endSpeech(chat);
    assert.deepEqual(project(st).map(r => r.key), ['umsg_next']);
  });

  it('updates one provisional bubble through final, stored correction and history', () => {
    const chat = 'speech-test-user';
    const st = store.getState(chat);
    const send = (text: string, is_final: boolean) =>
      store.receiveSpeech(chat, 'live_local', 'item', { role: 'user', text, is_final }, T0, false);
    const check = (text: string, provisional: boolean) => {
      const rows = project(st) as LiveLineSpec[];
      assert.deepEqual(rows.map(r => [r.key, r.text, r.provisional]), [['live_local', text, provisional]]);
    };
    send('Hi', false);
    check('Hi', true);
    send('Hi there', true);
    send('late', false);
    check('Hi there', false);
    const row = line('live_saved', 'user', 'Hi there!', T0);
    noteLiveRows(chat, { rows: [{ ...row, item_id: 'item', created_at: T0 / 1000 }] });
    check('Hi there!', false);
    store.setDurable(chat, [row], st.pagination);
    check('Hi there!', false);
  });

  it('waits for audio, caps at received words and freezes on interruption even after SSE', () => {
    const chat = 'speech-test-voice';
    const st = store.getState(chat);
    const read = () => project(st) as LiveLineSpec[];
    store.receiveSpeech(chat, 'local', 'a', { role: 'assistant', text: 'one', is_final: false }, T0, false);
    assert.equal(read().length, 0);
    store.tickSpeech(chat, T0 + 400, true);
    assert.equal(read()[0].text, 'one');
    noteLiveRows(chat, { rows: [{ ...line('live_saved', 'assistant', 'one two three', T0), item_id: 'a', created_at: T0 / 1000 }] });
    assert.equal(read()[0].text, 'one');
    store.tickSpeech(chat, T0 + 775, false);
    assert.equal(read()[0].text, 'one two');
    assert.ok(read()[0].provisional);
    store.tickSpeech(chat, T0 + 800, false, true);
    store.tickSpeech(chat, T0 + 5000, true);
    assert.deepEqual(read().map(l => [l.text, l.provisional, l.interrupted]), [['one two', false, true]]);
  });

  it('does not duplicate a stored item when the data channel is late', () => {
    const chat = 'speech-first-stored';
    const st = store.getState(chat);
    noteLiveRows(chat, { rows: [{ ...line('live_saved', 'user', 'Hello!', T0), item_id: 'u', created_at: T0 / 1000 }] });
    store.receiveSpeech(chat, 'local', 'u', { role: 'user', text: 'Hi', is_final: false }, T0, false);
    assert.deepEqual(project(st).map(r => r.key), ['live_saved']);
  });

  it('finishes a final on the fallback clock', () => {
    const chat = 'speech-test-fallback';
    store.receiveSpeech(chat, 'local', 'a', { role: 'assistant', text: 'one two', is_final: true }, T0, false);
    assert.equal(store.tickSpeech(chat, T0 + 750, false), true);
    assert.equal(store.tickSpeech(chat, T0 + 1125, false), false);
    const row = project(store.getState(chat))[0] as LiveLineSpec;
    assert.equal(row.text, 'one two');
    assert.equal(row.provisional, false);
  });
});

it('marks each PRIVATE line with a lock and escapes it in both reply views', async () => {
  const { renderAgentReply } = await import('../util/markdown.ts');
  const { escapeHtml } = await import('../util/dom.ts');
  for (const render of [undefined, escapeHtml]) {
    const html = renderAgentReply('Public. PRIVATE: <img>\nprivate: phone\nMore', render);
    assert.equal(html.match(/class="private-note"/g)?.length, 2);
    assert.match(html, /Public[\s\S]*🔒[\s\S]*&lt;img&gt;[\s\S]*phone[\s\S]*More/);
    assert.doesNotMatch(html, /<img>|private:/i);
  }
});

describe('sage.2 hand-overs', () => {
  const scope = { version: 1, live_call: 'peer', generation: 2, utterance_id: 'u', reply_id: 'r' } as const;
  const check = { ...scope, kind: 'check', call_id: 'c', request: 'Which city?', voicedAnswer: 'Paris',
    user_message_id: 'umsg_1', verdict: { kind: 'confirmed' } } as const;
  const ask = { ...u('umsg_1', 'opaque', T0), origin: 'live_ask', live_ask: check };
  const target = { ...line('target', 'assistant', 'Paris', T0 + 2000), live_ask: { ...scope, kind: 'line' as const } };

  it('joins the late line across identical words and reused ids, without parsing a verdict', () => {
    const specs = project(state({ durable: [ask,
      { ...target, parley_id: 'other', timestamp: T0 + 500, live_ask: { ...target.live_ask, generation: 1 } },
      { ...a('msg_1', 'Actually, no', T0 + 1000), live_ask: check }, target] }));
    assert.deepEqual(specs.map(s => s.kind), ['liveLine', 'liveLine', 'activityRow']);
    assert.deepEqual(specs.map(s => s.kind === 'liveLine' && s.verdict), [undefined, check.verdict, false]);
    const activity = specs[2];
    assert.ok(activity.kind === 'activityRow');
    assert.equal(activity.liveAsk?.answer, 'Actually, no');
    assert.equal(activity.liveAsk?.request, check.request);
  });

  it('shows one meeting disclosure even before the request reaches history', () => {
    const meta = { ...check, meeting: true, context: ['Voice: Paris'] };
    const reply = { ...a('msg_fast', 'Confirmed', T0), live_ask: meta };
    for (const durable of [[reply], [reply, { ...ask, live_ask: meta }]]) {
      const specs = project(state({ durable }));
      assert.deepEqual(specs.map(s => s.key), ['ask:umsg_1']);
      assert.ok(specs[0].kind === 'activityRow');
      assert.deepEqual(specs[0].liveAsk?.context, meta.context);
      assert.equal(specs[0].liveAsk?.answer, 'Confirmed');
    }
  });

  it('folds meeting answers into the ask and leaves spoken text alone', () => {
    const meta = { ...scope, kind: 'delegate' as const, meeting: true, call_id: 'd', request: 'Which city?' };
    const specs = project(state({ durable: [{ ...ask, live_ask: meta },
      { ...a('msg_d', 'Paris. PRIVATE: hotel', T0 + 1000), live_ask: meta }, target] }));
    assert.deepEqual(specs.map(s => s.kind), ['liveLine', 'activityRow']);
    assert.ok(specs[1].kind === 'activityRow');
    assert.equal(specs[1].liveAsk?.answer, 'Paris. PRIVATE: hotel');
  });

  it('a delegation the call did not speak keeps its written answer once; the live completion marks its row', () => {
    const meta = { ...scope, kind: 'delegate' as const, call_id: 'd', request: 'Tomorrow?', user_message_id: 'umsg_1' };
    let n = 0;
    for (const spoken of ['no', 'cut', 'yes', undefined] as const) {
      const chat = `parley:spoken-${++n}`;
      store.getState(chat).durable = [{ ...ask, live_ask: meta }, { ...a('msg_d', 'Dentist at nine.', T0 + 1000), live_ask: meta }, target];
      // What the bridge's completion does on a client: the proxy's live_rows envelope.
      noteLiveRows(chat, { rows: [], completion: spoken ? { ...meta, answer: 'Dentist at nine.', spoken } : { ...meta, answer: 'Dentist at nine.' } });
      const specs = project(store.getState(chat));
      // The written answer is the chat's one copy whatever happened on the call.
      assert.deepEqual(specs.filter(s => s.kind === 'assistant').map(s => s.kind === 'assistant' && s.text), ['Dentist at nine.']);
      const row = specs.find(s => s.kind === 'activityRow');
      assert.ok(row?.kind === 'activityRow' && row.liveAsk);
      assert.equal(row.liveAsk.spoken, spoken);
      assert.equal(liveAskSummary(row.liveAsk),
        'Asked the agent: Tomorrow?' + (spoken === 'no' ? ' · not spoken' : spoken === 'cut' ? ' · cut off' : ''));
    }
  });

  it('the expanded row shows the request as sent, the call lines, the frames and the outcome', () => {
    const meta = { ...scope, kind: 'delegate' as const, call_id: 'd', request: 'Tomorrow?', user_message_id: 'umsg_1',
      sent_request: '[Atlas refers to you, the agent.]\nTomorrow?', context: ['User: and tomorrow?', 'Voice: Let me check.'],
      pictures: 2 };
    const frames = [1, 2].map(i => ({ url: `/api/parley/uploads/umsg_1/${i}`, mimeType: 'image/jpeg', fileName: `frame-${i}.jpg` }));
    const chat = 'parley:sections-new';
    store.getState(chat).durable = [{ ...ask, live_ask: meta, attachments: frames } as any,
      { ...a('msg_d', 'Dentist at nine.', T0 + 1000), live_ask: meta }, target];
    noteLiveRows(chat, { rows: [], completion: { ...meta, answer: 'Dentist at nine.', spoken: 'cut', answered_ms: 4200 } });
    const row = project(store.getState(chat)).find(s => s.kind === 'activityRow');
    assert.ok(row?.kind === 'activityRow' && row.liveAsk);
    assert.equal(row.liveAsk.frames?.length, 2);
    assert.deepEqual(liveAskSections(row.liveAsk), {
      request: '[Atlas refers to you, the agent.]\nTomorrow?',
      context: ['User: and tomorrow?', 'Voice: Let me check.'],
      camera: '2 frames',
      outcome: 'Answered in 4.2 s · cut off',
    });
    // The summary line keeps the short request.
    assert.equal(liveAskSummary(row.liveAsk), 'Asked the agent: Tomorrow? · cut off');
  });

  it('a row from before sent_request shows what it has', () => {
    const old = { ...scope, kind: 'delegate' as const, call_id: 'd', request: 'Tomorrow?', user_message_id: 'umsg_1', context: ['User: hi', ''] };
    const specs = project(state({ durable: [{ ...ask, live_ask: old }, { ...a('msg_d', 'Free.', T0 + 1000), live_ask: old }, target] }));
    const row = specs.find(s => s.kind === 'activityRow');
    assert.ok(row?.kind === 'activityRow' && row.liveAsk);
    assert.deepEqual(liveAskSections(row.liveAsk), { request: 'Tomorrow?', context: ['User: hi'], camera: 'None', outcome: 'Answered' });
    // A text-only row (no metadata at all): parsed from what was sent.
    const parsed = liveAskView('[Live call, the last things said (most recent last)]\nUser: hi\n\n[Request from the live call]\nBook it');
    assert.deepEqual(liveAskSections(parsed), { request: 'Book it', context: ['User: hi'], camera: 'None', outcome: 'No answer yet' });
    assert.equal(liveAskSections({ ...parsed, answeredMs: 12_400, verdict: { kind: 'confirmed' }, pictures: 1 }).outcome, 'Answered in 12 s · confirmed');
    assert.equal(liveAskSections({ ...parsed, pictures: 1 }).camera, '1 frame');
  });

  it('a hand-over withdrawn on the call says cancelled, whatever else its row carries', () => {
    const meta = { ...scope, kind: 'delegate' as const, call_id: 'd', request: 'Tomorrow?', user_message_id: 'umsg_1' };
    const chat = 'parley:cancelled';
    store.getState(chat).durable = [{ ...ask, live_ask: meta }, target];
    noteLiveRows(chat, { rows: [], completion: { ...meta, cancelled: true, steered: ['make it Friday'], spoken: 'no' } });
    const row = project(store.getState(chat)).find(s => s.kind === 'activityRow');
    assert.ok(row?.kind === 'activityRow' && row.liveAsk);
    assert.equal(row.liveAsk.cancelled, true);
    assert.equal(liveAskSummary(row.liveAsk), 'Asked the agent: Tomorrow? · cancelled');
    assert.equal(liveAskSections(row.liveAsk).outcome, 'Cancelled');
    // A row without the mark is unchanged.
    assert.equal(liveAskSummary({ ...row.liveAsk, cancelled: undefined }), 'Asked the agent: Tomorrow? · not spoken');
  });

  describe('reading marks: spoken_part, truncated, read_stopped, steered, restart_of', () => {
    const meta = { ...scope, kind: 'delegate' as const, call_id: 'd', request: 'Tomorrow?', user_message_id: 'umsg_1' };
    let n = 0;
    const rowFor = (completion: Record<string, unknown>) => {
      const chat = `parley:reading-${++n}`;
      store.getState(chat).durable = [{ ...ask, live_ask: meta }, { ...a('msg_d', 'Dentist at nine. Bring the card.', T0 + 1000), live_ask: meta }, target];
      noteLiveRows(chat, { rows: [], completion: { ...meta, answer: 'Dentist at nine. Bring the card.', ...completion } as any });
      const row = project(store.getState(chat)).find(s => s.kind === 'activityRow');
      assert.ok(row?.kind === 'activityRow' && row.liveAsk);
      return row.liveAsk;
    };

    it('truncated alone: spoke the first part, and the Spoken section shows what was read', () => {
      const r = rowFor({ spoken: 'yes', truncated: true, spoken_part: 'Dentist at nine. The rest is in the chat.', answered_ms: 3000 });
      assert.equal(liveAskSummary(r), 'Asked the agent: Tomorrow? · spoke the first part');
      assert.deepEqual(liveAskSections(r), { request: 'Tomorrow?', context: [], camera: 'None',
        outcome: 'Answered in 3.0 s · spoke the first part', spoken: 'Dentist at nine. The rest is in the chat.' });
    });

    it('read_stopped: reading stopped, with the reason in words; an unknown reason shows raw', () => {
      const words: [string, string][] = [['interrupted', 'you spoke over it'], ['new_utterance', 'you said something new'],
        ['muted', 'muted'], ['quiet', 'agent set to quiet'], ['server_gone', 'server_gone']];
      for (const [reason, said] of words) {
        const r = rowFor({ spoken: 'cut', truncated: true, read_stopped: reason, spoken_part: 'Dentist at nine.' });
        assert.equal(liveAskSummary(r), 'Asked the agent: Tomorrow? · reading stopped');
        const sec = liveAskSections(r);
        assert.equal(sec.outcome, 'Answered · reading stopped');
        assert.deepEqual(sec.notes, [`Reading stopped: ${said}`]);
        assert.equal(sec.spoken, 'Dentist at nine.');
      }
      // Stopped without the truncated flag still says it stopped.
      assert.equal(liveAskSummary(rowFor({ read_stopped: 'muted' })), 'Asked the agent: Tomorrow? · reading stopped');
    });

    it('nothing spoken stays not spoken; cancelled wins over every reading mark', () => {
      assert.equal(liveAskSummary(rowFor({ spoken: 'no', truncated: true })), 'Asked the agent: Tomorrow? · not spoken');
      const r = rowFor({ cancelled: true, truncated: true, read_stopped: 'interrupted', steered: ['make it Friday', 'make it Monday'] });
      assert.equal(liveAskSummary(r), 'Asked the agent: Tomorrow? · cancelled');
      const sec = liveAskSections(r);
      assert.equal(sec.outcome, 'Answered · cancelled');
      assert.deepEqual(sec.notes, ['Reading stopped: you spoke over it', 'Changed to: make it Monday']);
    });

    it('steered and restart_of: plain lines under the outcome', () => {
      const steered = liveAskSections(rowFor({ cancelled: true, steered: ['make it Friday'] }));
      assert.deepEqual(steered.notes, ['Changed to: make it Friday']);
      const restart = rowFor({ restart_of: 'umsg_0', spoken: 'yes' });
      assert.equal(liveAskSummary(restart), 'Asked the agent: Tomorrow?');
      assert.deepEqual(liveAskSections(restart).notes, ['Replaces a cancelled request']);
    });

    it('missing or malformed fields render exactly as before', () => {
      const plain = rowFor({ spoken: 'cut' });
      const odd = rowFor({ spoken: 'cut', truncated: 'yes', read_stopped: '  ', spoken_part: 7, steered: 'x', restart_of: '' });
      for (const r of [plain, odd]) {
        assert.equal(liveAskSummary(r), 'Asked the agent: Tomorrow? · cut off');
        assert.deepEqual(liveAskSections(r), { request: 'Tomorrow?', context: [], camera: 'None', outcome: 'Answered · cut off' });
      }
    });

    it('a verification takes no reading marks', () => {
      const r = rowFor({ kind: 'check', truncated: true, read_stopped: 'muted', spoken_part: 'x' });
      assert.equal(r.truncated, undefined);
      assert.equal(r.readStopped, undefined);
      assert.equal(liveAskSections(r).spoken, undefined);
      assert.equal(liveAskSections(r).notes, undefined);
    });
  });

  it('leaves missing targets unmarked and keeps a validated You', () => {
    const specs = project(state({ durable: [ask,
      { ...target, live_ask: { ...target.live_ask, utterance_id: 'wrong' } },
      { ...line('user', 'user', 'You', T0 + 3000), live_ask: { ...scope, kind: 'line', validated: true } }] }));
    assert.equal(specs.filter(s => s.kind === 'liveLine').length, 2);
    assert.ok(!specs.some(s => s.kind === 'liveLine' && s.verdict));
  });
});
