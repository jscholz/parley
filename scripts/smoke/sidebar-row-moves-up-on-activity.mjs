// A session moves to the top of the sidebar — and under "Today" — the
// moment something happens in it, not when the server's list catches up.
//
// Field 2026-12-05: "I resumed an old thread … the turn landed, and then a
// couple of seconds passed before that session got pulled up to the today
// section of the sidebar. I'd like that to be instantaneous." A send in an
// existing session changed nothing locally; the row only moved when the
// session list was re-fetched after the turn.
//
// The server's session list is held for 6 s throughout, so every assertion
// here is about what the client does on its own:
//   1. send in a session last used two days ago → its row is first in the
//      recency list, under "Today", at once;
//   2. a list answer that still carries the OLD time (it was already on its
//      way) does not put it back;
//   3. a reply landing in a different, older session moves that one up too.
import { waitForReady, openSidebar, clickRow, pollUntil, send, assert } from './lib.mjs';

export const NAME = 'sidebar-row-moves-up-on-activity';
export const DESCRIPTION = 'Sending in an old session, or a reply landing in one, moves its sidebar row to the top under Today immediately; a stale list answer cannot move it back';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const OLD = 'parley:sb-old-thread';
const OTHER_OLD = 'parley:sb-other-old';
const RECENT = ['parley:sb-recent-a', 'parley:sb-recent-b', 'parley:sb-recent-c'];
const DAY = 86_400_000;

export function MOCK_SETUP(mock) {
  const now = Date.now();
  const chat = (id, title, ageMs) => mock.addChat(id, { title, source: 'parley', lastActiveAt: now - ageMs, messages: [
    { role: 'user', content: `seed for ${title}`, parley_id: `umsg_${id.slice(-8)}`, timestamp: (now - ageMs) / 1000 - 5 },
    { role: 'assistant', content: `${title} MARKER`, message_id: `msg_${id.slice(-8)}`, timestamp: (now - ageMs) / 1000 } ] });
  RECENT.forEach((id, i) => chat(id, `Recent ${i}`, (i + 1) * 60_000));
  chat(OLD, 'Osprey backpack', 2 * DAY + 3_600_000);
  chat(OTHER_OLD, 'Other old thread', 3 * DAY);
  mock.setAutoReplyEnabled?.(false);
}

/** Recency rows in order, each with the bucket header above it. */
const rows = (page) => page.evaluate(() => {
  const out = []; let bucket = '';
  for (const li of document.querySelectorAll('#sessions-list > li')) {
    if (li.classList.contains('sess-bucket')) { bucket = li.textContent.trim(); continue; }
    const id = li.getAttribute('data-chat-id'); if (id) out.push({ id, bucket });
  }
  return out;
});

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSidebar(page);
  await pollUntil(page, (id) => !!document.querySelector(`#sessions-list li[data-chat-id="${id}"]`), OLD, { timeout: 8000, label: 'old thread not listed' });
  let r = await rows(page);
  const before = r.findIndex((x) => x.id === OLD);
  assert(before >= 3 && r[before].bucket !== 'Today', `setup: the old thread should sit below the recent ones, outside Today (index ${before}, bucket ${r[before]?.bucket})`);
  await clickRow(page, OLD);
  await pollUntil(page, () => /Osprey backpack MARKER/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 8000, label: 'old thread did not open' });
  await page.waitForTimeout(1200);   // open settles; any list refresh from the switch is done

  // From here the server's list is slow.
  mock.setSessionsDelay(6000);

  // ── 1. Send in the old thread ──
  const t0 = Date.now();
  await send(page, 'which size fits a 16" laptop?');
  await pollUntil(page, (id) => { const first = document.querySelector('#sessions-list > li[data-chat-id]'); return first?.getAttribute('data-chat-id') === id; }, OLD, { timeout: 1500, label: 'after a send the session did not move to the top of the list within 1.5 s (the server list is held for 6 s)' });
  const sendMs = Date.now() - t0;
  // pollUntil has a reliability floor on its timeout, so the budget is
  // checked here: the server list is held for 6 s, anything fast is local.
  assert(sendMs < 2000, `after a send the session reached the top only after ${sendMs} ms — it waited for the server list`);
  r = await rows(page);
  assert(r[0].id === OLD && r[0].bucket === 'Today', `the session must be first and under Today, got ${JSON.stringify(r[0])}`);
  log(`send in a 2-day-old session: row first, under Today, ${sendMs} ms after the send ✓`);

  // ── 2. A list answer still carrying the old time ──
  // (What an answer that was already on its way looks like: the server row
  // as it was before the send.)
  mock.setSessionsDelay(0);
  const oldChat = mock.getChat(OLD);
  const freshActive = oldChat.lastActiveAt;
  oldChat.lastActiveAt = Date.now() - 2 * DAY - 3_600_000;
  mock.pushSessionChanged(RECENT[2], 'Recent 2 retitled');   // forces a list refresh
  await pollUntil(page, () => /Recent 2 retitled/.test(document.getElementById('sessions-list')?.textContent || ''), null, { timeout: 6000, label: 'the list refresh never landed' });
  await page.waitForTimeout(400);
  r = await rows(page);
  assert(r[0].id === OLD && r[0].bucket === 'Today', `a stale list answer moved the session back: first row is ${JSON.stringify(r[0])}`);
  log('a list answer with the old time does not move it back ✓');
  oldChat.lastActiveAt = freshActive;

  // ── 3. A reply lands in another old session while this one is on screen ──
  mock.setSessionsDelay(6000);
  r = await rows(page);
  const otherBefore = r.findIndex((x) => x.id === OTHER_OLD);
  assert(otherBefore > 0 && r[otherBefore].bucket !== 'Today', `setup: the other old thread should be down the list (index ${otherBefore})`);
  const t1 = Date.now();
  mock.pushReply(OTHER_OLD, 'A reply that landed in a chat that is not on screen.', 'msg_sb_bg_reply');
  await pollUntil(page, (id) => document.querySelector('#sessions-list > li[data-chat-id]')?.getAttribute('data-chat-id') === id, OTHER_OLD, { timeout: 1500, label: 'a reply landing in an old session did not move it to the top within 1.5 s' });
  const replyMs = Date.now() - t1;
  assert(replyMs < 2000, `after a reply the session reached the top only after ${replyMs} ms — it waited for the server list`);
  r = await rows(page);
  assert(r[0].id === OTHER_OLD && r[0].bucket === 'Today' && r[1].id === OLD, `after the reply: ${JSON.stringify(r.slice(0, 2))}`);
  log(`reply landing in a 3-day-old session: row first, under Today, ${replyMs} ms ✓`);
  mock.setSessionsDelay(0);
}
