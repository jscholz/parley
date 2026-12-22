// Doc-module unit tests. Strip-only TS.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { meetingBlocks, parseTsToken, wireTapToSeek, speakerName, meetingMetaParts } from './doc.ts';
import { docKindLabel, docKindIcon, icon } from '../../ui/icons.ts';

// ── parseTsToken (player strip tap-to-seek; capture plan §3.6) ────────
test('parseTsToken: rolling, mark, diarized, and hour-long forms', () => {
  assert.equal(parseTsToken('**[+0:45]** words'), 45);
  assert.equal(parseTsToken('[+12:03] more'), 723);
  assert.equal(parseTsToken('[MARK 1:05]'), 65);
  assert.equal(parseTsToken('**Speaker 1** [6:02]: text'), 362);
  assert.equal(parseTsToken('[+1:02:03] long meeting'), 3723);
  assert.equal(parseTsToken('no timestamp here'), null);
});

// ── wireTapToSeek: tap a transcript line seeks, but never STARTS audio
//    (field 2026-08-14: clicking text to read unexpectedly played the
//    recording, esp. after the first manual play unlocked autoplay). ──
test('wireTapToSeek: seeks in both states, plays ONLY when already playing', () => {
  // Minimal fake DOM exercising the REAL handler branch: parseTsToken
  // over node.textContent + the audio.paused gate. The clicked block
  // carries a timestamp token so the walk resolves on the first node.
  let playCalls = 0;
  const audio = {
    currentTime: 0,
    paused: true,
    play() { playCalls++; return Promise.resolve(); },
  };
  const clickedNode = {
    textContent: '**[+0:45]** the part I clicked',
    closest() { return clickedNode; },       // ev.target.closest(...) → itself
    previousElementSibling: null,
  };
  const container = { querySelector: () => audio };
  let handler = null;
  const md = {
    classList: { add() {} },
    addEventListener(type, fn) { if (type === 'click') handler = fn; },
    closest() { return container; },          // md.closest(...) → player container
  };
  wireTapToSeek(md as unknown as HTMLElement);
  assert.ok(handler, 'click handler must be registered');

  const ev = { target: clickedNode };

  // PAUSED: clicking a line seeks the playhead but must NOT start audio.
  audio.paused = true;
  handler(ev);
  assert.equal(audio.currentTime, 45, 'paused: playhead should seek to the token');
  assert.equal(playCalls, 0, 'paused: a text click must NOT start playback');

  // PLAYING: clicking a line seeks AND follows along (stays playing).
  audio.paused = false;
  audio.currentTime = 0;
  handler(ev);
  assert.equal(audio.currentTime, 45, 'playing: playhead should seek to the token');
  assert.equal(playCalls, 1, 'playing: seek should keep audio going');
});

// ── splitLeadingMetaLine (UX-pass point 5) ────────────────────────────

import { splitLeadingMetaLine } from './doc.ts';

test('splitLeadingMetaLine: lifts the capture meta line, body keeps the rest', () => {
  const body = '_Recorded 2026-08-18 10:35 · 1:34:39 · diarized_\n\n**A:** hello';
  const { meta, rest } = splitLeadingMetaLine(body, 'markdown');
  assert.equal(meta, 'Recorded 2026-08-18 10:35 · 1:34:39 · diarized');
  assert.equal(rest, '**A:** hello');
});

test('splitLeadingMetaLine: strict — only a whole `_…_` first line qualifies', () => {
  // snake_case mid-line, __bold__ markers, and asterisk italics all
  // pass through untouched: this must never eat transcript content.
  for (const s of [
    'uses snake_case_names everywhere',
    '__bold opener__ then text',
    '*italic opener* then text',
    'plain first line\n_second line meta?_',
  ]) {
    const { meta, rest } = splitLeadingMetaLine(s, 'markdown');
    assert.equal(meta, null, s);
    assert.equal(rest, s);
  }
});

test('splitLeadingMetaLine: non-markdown formats pass through whole', () => {
  const s = '_Recorded 2026-08-18_\nbody';
  assert.equal(splitLeadingMetaLine(s, 'text').meta, null);
  assert.equal(splitLeadingMetaLine(s, 'html').meta, null);
  assert.equal(splitLeadingMetaLine(s, undefined).meta, null);
});

test('splitLeadingMetaLine: meta-only doc leaves an empty body, not a crash', () => {
  const { meta, rest } = splitLeadingMetaLine('_Recorded 2026-08-18 10:35_', 'markdown');
  assert.equal(meta, 'Recorded 2026-08-18 10:35');
  assert.equal(rest, '');
});

// B2 live-transcript nit: capture transcripts (live push AND the
// transcript-endpoint heal) open `# Title` THEN the meta line — the
// first-line-only rule never caught the app's own most common shape.
test('splitLeadingMetaLine: lifts the meta line from under a leading heading', () => {
  const body = '# Board sync\n\n_Live transcript — recording in progress; updates roughly every minute._\n\n**[+0:00]** hello';
  const { meta, rest } = splitLeadingMetaLine(body, 'markdown');
  assert.equal(meta, 'Live transcript — recording in progress; updates roughly every minute.');
  assert.equal(rest, '# Board sync\n\n**[+0:00]** hello', 'the heading stays in the body');
});

test('splitLeadingMetaLine: speaker-count meta (2026-10-09) lifts cleanly', () => {
  const body = '# redacted\n\n_Recorded 2026-10-09 20:05 · 1:03:16 · diarized (4 speakers)_\n\n**Speaker 0** [0:03]: hi';
  const { meta, rest } = splitLeadingMetaLine(body, 'markdown');
  assert.equal(meta, 'Recorded 2026-10-09 20:05 · 1:03:16 · diarized (4 speakers)');
  assert.equal(rest, '# redacted\n\n**Speaker 0** [0:03]: hi');
});

test('splitLeadingMetaLine: heading + finished-capture meta', () => {
  const body = '# Board sync\n\n_Recorded 2026-08-18 10:35 · 1:34:39 · diarized_\n\n**Speaker 0** [0:00]: hi';
  const { meta, rest } = splitLeadingMetaLine(body, 'markdown');
  assert.equal(meta, 'Recorded 2026-08-18 10:35 · 1:34:39 · diarized');
  assert.equal(rest, '# Board sync\n\n**Speaker 0** [0:00]: hi');
});

test('splitLeadingMetaLine: heading without a meta line passes through whole', () => {
  for (const s of [
    '# Title\n\nplain first paragraph',
    '# Title\n\nuses snake_case_names everywhere',
    '# Title\n\n__bold opener__ then text',
    // Only ONE heading may precede the meta — a second heading means
    // the `_…_` line is deep in the document, not doc metadata.
    '# Title\n\n## Section\n\n_not a meta line_',
  ]) {
    const { meta, rest } = splitLeadingMetaLine(s, 'markdown');
    assert.equal(meta, null, s);
    assert.equal(rest, s);
  }
});

// ── isSpeakerLead (B2 — diarized speaker anchors) ─────────────────────

import { isSpeakerLead } from './doc.ts';

test('isSpeakerLead: speakers yes, timestamp/mark tokens no', () => {
  assert.equal(isSpeakerLead('Speaker 0'), true);
  assert.equal(isSpeakerLead('Alice:'), true);
  assert.equal(isSpeakerLead('[+0:45]'), false);
  assert.equal(isSpeakerLead('[MARK 1:05]'), false);
  assert.equal(isSpeakerLead(''), false);
  assert.equal(isSpeakerLead('  [0:12]'), false);
});

// ── Document header meta line (spec 2026-12-16) ─────────────────────
test('speakerName: strips the colon and any timestamp token', () => {
  assert.equal(speakerName('Alex:'), 'Alex');
  assert.equal(speakerName('Speaker 0 [0:44]:'), 'Speaker 0');
  assert.equal(speakerName('Speaker 1 0:44:'), 'Speaker 1');
  assert.equal(speakerName('Dr. redacted redacted: '), 'Dr. redacted redacted');
});

test('meetingMetaParts: date, length and speakers from the Recorded line', () => {
  const p = meetingMetaParts('Recorded 2026-12-15 11:54 · 20:00 · diarized (3 speakers)', { receivedAt: 0 });
  assert.deepEqual(p, { when: '15 Dec 11:54', duration: '20:00', speakers: 3 });
  const hour = meetingMetaParts('Recorded 2026-08-18 10:35 · 1:34:39 · diarized', { receivedAt: 0 });
  assert.equal(hour.duration, '1:34:39');
  assert.equal(hour.speakers, 0);
});

test('meetingMetaParts: falls back to the doc when there is no Recorded line', () => {
  const at = new Date(2026, 11, 5, 9, 7).getTime();
  const p = meetingMetaParts(null, { receivedAt: at, durationMs: 658_000 });
  assert.deepEqual(p, { when: '5 Dec 09:07', duration: '10:58', speakers: 0 });
});

test('docKindLabel / docKindIcon: the iPhone vocabulary', () => {
  assert.equal(docKindLabel({ format: 'markdown' }), 'Markdown');
  assert.equal(docKindLabel({ format: 'html' }), 'Web page');
  assert.equal(docKindLabel({ format: 'text' }), 'Text');
  assert.equal(docKindLabel({ source: 'capture', format: 'markdown' }), 'Meeting');
  assert.equal(docKindLabel({ source: 'capture', format: 'markdown', content: '# Live call 2026-12-20 13:05\n\n_Live call · Recorded …_\n' }), 'Live call');
  assert.equal(docKindIcon({ source: 'capture' }), 'meetingDoc');
  assert.equal(docKindIcon({ format: 'html' }), 'webPage');
  assert.equal(docKindIcon({ format: 'markdown' }), 'document');
});

test('icon: one outline grammar — 24 grid, 1.75 stroke, round caps', () => {
  for (const name of ['document', 'pin', 'activity', 'close', 'more', 'openInChat', 'download', 'trash', 'speak', 'markUnread', 'fork', 'rewind', 'search', 'back'] as const) {
    const svg = icon(name);
    assert.match(svg, /viewBox="0 0 24 24"/);
    assert.match(svg, /stroke-width="1\.75"/);
    assert.match(svg, /stroke-linecap="round"/);
    assert.match(svg, /fill="none"/);
  }
});

import { shareCandidates } from './doc.ts';
test('shareCandidates: a file Chrome\'s share sheet takes (markdown goes as .txt — canShare cannot be asked), then the text', () => {
  // 2026-12-18: Chrome refused every .md share with "NotAllowedError:
  // Permission denied" although canShare() had said yes.
  const md = shareCandidates({ content: '# Note', title: 'Contractor note', format: 'markdown', path: '/w/contractor-note.md' });
  assert.equal(md.length, 2);
  assert.equal((md[0].files as File[])[0].name, 'contractor-note.txt');
  assert.equal((md[0].files as File[])[0].type, 'text/plain');
  assert.deepEqual({ title: md[1].title, text: md[1].text }, { title: 'Contractor note', text: '# Note' });
  const untitled = shareCandidates({ content: '# N', title: 'Kickoff: duplex', format: 'markdown', path: '' });
  assert.equal((untitled[0].files as File[])[0].name, 'kickoff-duplex.txt');
  const html = shareCandidates({ content: '<p>x</p>', title: 'Page', format: 'html', path: '/w/page.html' });
  assert.deepEqual([(html[0].files as File[])[0].name, (html[0].files as File[])[0].type], ['page.html', 'text/html']);
  const txt = shareCandidates({ content: 'plain', title: 'T', format: 'text', path: '/w/notes.txt' });
  assert.deepEqual([(txt[0].files as File[])[0].name, (txt[0].files as File[])[0].type], ['notes.txt', 'text/plain']);
  const src = shareCandidates({ content: 'print(1)', title: 'S', format: 'text', path: '/w/run.py' });
  assert.deepEqual([(src[0].files as File[])[0].name, (src[0].files as File[])[0].type], ['run.txt', 'text/plain']);
});

test('meeting blocks group adjacent speakers and pending lines while retaining seek times', () => {
  const blocks = meetingBlocks('**Alex (Speaker 2)** [0:01]: First\n\n**Alex (Speaker 2)** [0:04]: Again'
    + '\n\n**[+0:05]** Pending\n\n**[+0:09]** More\n\n**Speaker 1** [0:12]: Last');
  assert.deepEqual(blocks.map(b => [b.name, b.id, b.lines.map(l => l.time)]), [
    ['Alex', '2', ['0:01', '0:04']], ['…', undefined, ['0:05', '0:09']], ['Speaker 1', '1', ['0:12']],
  ]);
});

test('meeting blocks accept plain final turns and explicit owner labels without guessing an owner from speaker numbers', () => {
  const blocks = meetingBlocks('Speaker 0 [0:12]: Hello.\nSpeaker 0 [0:19]: Again.\n\n**You** [1:45]: Thanks.');
  assert.deepEqual(blocks.map(b => [b.name, b.lines.length]), [['Speaker 0', 2], ['You', 1]]);
});
