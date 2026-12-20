// Live calls are not meetings (owner, 2026-12-20): a meeting is what the
// user creates and manages; a live call is recorded on the side and is
// replayed from its card in the chat. So a chat whose only capture is a
// live call gets no meeting badge, is not under the Meetings lens, and has
// no Transcript button — while a real meeting keeps all three.
//
// Two servers: the current one leaves calls out of GET /captures by
// default (proxy capture.ts captureListKind; ?kind= opts in for tools),
// and one from before that, which lists every kind — the web client must
// not count a call either way (meetingsIndex.ts).

import { waitForReady, assert, pollUntil } from './lib.mjs';

export const NAME = 'live-call-not-a-meeting';
export const DESCRIPTION = 'A live-call capture is not listed or counted as a meeting (badge, Meetings lens, Transcript button); ?kind= still reaches it';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

const MEET = 'parley:mock-nam-meeting';
const CALL = 'parley:mock-nam-call';

export function MOCK_SETUP(mock) {
  const now = Date.now();
  const chat = (id, title, ago) => mock.addChat(id, {
    title, lastActiveAt: now - ago,
    messages: [{ role: 'assistant', content: `${title} body`, message_id: `m-${id}`, timestamp: (now - ago) / 1000 }],
  });
  chat(MEET, 'Planning (recorded)', 2_000);
  chat(CALL, 'Kitchen call', 4_000);
  mock.addCapture(MEET, { id: 'cap_nam_meeting', title: 'Planning recording' });
  mock.addCapture(CALL, { id: 'cap_nam_call', kind: 'live-call' });
}

const chip = (lens) => `#sess-lens .sess-lens-chip[data-lens="${lens}"]`;

async function check(page, label) {
  await page.evaluate(() => document.body.classList.add('sidebar-expanded'));
  await pollUntil(page, async () => {
    const mi = await import('/build/capture/meetingsIndex.mjs');
    return mi.meetingsLoaded();
  }, undefined, { timeout: 8_000, label: `${label}: the meetings index never loaded` });
  const idx = await page.evaluate(async ([m, c]) => {
    const mi = await import('/build/capture/meetingsIndex.mjs');
    return { meet: mi.meetingCountFor(m), call: mi.meetingCountFor(c) };
  }, [MEET, CALL]);
  assert(idx.meet === 1 && idx.call === 0, `${label}: only the meeting counts: ${JSON.stringify(idx)}`);
  // The drawer: a badge on the meeting's row only.
  await pollUntil(page, (id) => document.querySelector(`#sessions-list li[data-chat-id="${id}"]`)?.dataset.meetings === '1', MEET,
    { timeout: 8_000, label: `${label}: the meeting's row lost its badge` });
  const callBadge = await page.evaluate((id) => document.querySelector(`#sessions-list li[data-chat-id="${id}"]`)?.dataset.meetings ?? null, CALL);
  assert(callBadge === null, `${label}: the call's row has a meeting badge (${callBadge})`);
  // The Meetings lens lists the meeting's chat, not the call's.
  await page.evaluate((sel) => document.querySelector(sel).click(), chip('meetings'));
  await pollUntil(page, ([m, c]) => {
    const ids = [...document.querySelectorAll('#sessions-list li[data-chat-id]')].map((li) => li.dataset.chatId);
    return ids.includes(m) && !ids.includes(c);
  }, [MEET, CALL], { timeout: 8_000, label: `${label}: the Meetings lens lists the call` });
  await page.evaluate((sel) => document.querySelector(sel).click(), chip('all'));
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await check(page, 'current server');
  // Tools still reach calls, by asking.
  const kinds = await page.evaluate(async () => {
    const all = await (await fetch('/api/parley/captures?kind=all')).json();
    const calls = await (await fetch('/api/parley/captures?kind=live-call')).json();
    const plain = await (await fetch('/api/parley/captures')).json();
    return { all: all.captures.map((c) => c.id).sort(), calls: calls.captures.map((c) => c.id), plain: plain.captures.map((c) => c.id) };
  });
  assert(JSON.stringify(kinds.plain) === '["cap_nam_meeting"]' && JSON.stringify(kinds.calls) === '["cap_nam_call"]'
    && kinds.all.length === 2, `GET /captures by kind: ${JSON.stringify(kinds)}`);
  log('current server: the call is not a meeting (no badge, not under Meetings); ?kind= reaches it');

  mock.setCaptureListFiltersKinds(false);
  await waitForReady(page);
  await check(page, 'older server');
  log('older server listing every kind: the client still does not count the call');
  mock.setCaptureListFiltersKinds(true);
}
