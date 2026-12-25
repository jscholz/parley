// Opening a long cached chat AT a message — from an Activity row, a
// notification, a pin in another chat — lands on that message without
// putting the whole cache on screen.
//
// Regression (responsiveness watch, first tab on the bounded-mount
// build): a chat opened from an unread Activity item came up with 839 rows
// / 63,000 DOM nodes. An open with a target message cancelled the mount
// window outright ("the target must be in the DOM right after the
// render"), so the most common way he opens a chat was never bounded.
// The window is now built around the target instead.
//
//   1. Activity row for a fresh reply in a 600-row cached chat: the reply
//      is on screen and flashed, at most ~200 rows are mounted, and
//      scrolling up from there still finds older rows in order.
//   2. Pin, from another chat, on a message 500 rows up: lands on it with
//      no server round trip and no "…" gap; everything from just above it
//      to the latest message is mounted in order (a window always runs
//      through the tail), nothing older.
import { waitForReady, openSidebar, clickRow, pollUntil, assert, growTranscriptCache, openDrawerTab } from './lib.mjs';

export const NAME = 'long-cached-chat-opened-at-message';
export const DESCRIPTION = 'Opening a long cached chat at a message (Activity row, cross-chat pin) lands on it with a bounded mount, locally, with no gap';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const SOURCE = 'parley:opened-at-source';
const VIEWED = 'parley:opened-at-viewed';
const ROWS = 600;
const DEEP = 100;
const REPLY_ID = 'msg_oa_fresh_reply';
const MAX_MOUNTED = 200;

function build() {
  const t0 = Math.floor(Date.now() / 1000) - ROWS * 45 - 600;
  const messages = [];
  for (let i = 0; i < ROWS; i++) {
    if (i % 2 === 0) messages.push({ role: 'user', content: `question ${i}: what about the ${i}th thing?`, parley_id: `umsg_oa${i}`, timestamp: t0 + i * 45 });
    else messages.push({ role: 'assistant', content: `Answer ${i}. One paragraph with enough words to wrap across a couple of lines in the bubble.`, message_id: `msg_oa${i}`, timestamp: t0 + i * 45 });
  }
  return messages;
}
const MESSAGES = build();
const EXPECTED = MESSAGES.map((m) => m.message_id || m.parley_id);
const LAST = EXPECTED[ROWS - 1];
const PIN_ID = MESSAGES[DEEP].parley_id;

export function MOCK_SETUP(mock) {
  mock.addChat(SOURCE, { title: 'Long source chat', source: 'parley', messages: MESSAGES.slice(), lastActiveAt: Date.now() - 5000 });
  mock.addChat(VIEWED, { title: 'Viewed chat', source: 'parley', lastActiveAt: Date.now() - 1000, messages: [
    { role: 'user', content: 'viewed seed', parley_id: 'umsg_oa_viewed', timestamp: MESSAGES[0].timestamp }, { role: 'assistant', content: 'VIEWED MARKER', message_id: 'msg_oa_viewed', timestamp: MESSAGES[0].timestamp + 1 } ] });
  mock.setAutoReplyEnabled?.(false);
}

const rowKeys = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#transcript [data-key]')).map((el) => el.getAttribute('data-key')).filter((k) => /^(umsg_oa|msg_oa)\d+$/.test(k)));
const inView = (page, key) => page.evaluate((k) => { const el = document.querySelector(`#transcript [data-key="${k}"]`); if (!el) return false; const t = document.getElementById('transcript').getBoundingClientRect(); const r = el.getBoundingClientRect(); return r.bottom > t.top && r.top < t.bottom; }, key);
const viewedBack = async (page) => {
  await openSidebar(page);
  await clickRow(page, VIEWED);
  await pollUntil(page, () => /VIEWED MARKER/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 8000, label: 'viewed chat did not paint' });
  await page.waitForTimeout(600);
};

export default async function run({ page, log, mock }) {
  const fetches = [];
  page.on('request', (r) => { const u = r.url(); if (/\/messages\?/.test(u) && /around=|before=/.test(u)) fetches.push(u.split('?')[1]); });
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, SOURCE);
  await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), LAST, { timeout: 15000, label: 'source chat did not paint' });
  await page.waitForTimeout(3000);
  assert(await growTranscriptCache(page, SOURCE, MESSAGES) === ROWS, 'cache was not grown');
  await viewedBack(page);
  await page.reload({ waitUntil: 'domcontentloaded' });   // boots into the viewed chat; the source lives in the cache only
  await pollUntil(page, () => /VIEWED MARKER/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 15000, label: 'boot did not paint the viewed chat' });
  await page.waitForTimeout(2500);

  // ── 1. Activity row for a fresh reply ──
  mock.pushEnvelope({ type: 'reply_delta', chat_id: SOURCE, message_id: REPLY_ID, text: 'FRESH REPLY that arrived while another chat was on screen.' });
  mock.pushEnvelope({ type: 'reply_final', chat_id: SOURCE, message_id: REPLY_ID });
  await page.waitForFunction(() => { const b = document.getElementById('activity-drawer-count-rail'); return !!b && !b.hidden; }, null, { timeout: 5000, polling: 80 });
  await openDrawerTab(page, 'activity');
  await page.waitForSelector(`#activity-drawer-panel:not([hidden]) .activity-drawer-item[data-activity-id="${REPLY_ID}"]`, { timeout: 4000 });
  await page.locator(`#activity-drawer-panel .activity-drawer-item[data-activity-id="${REPLY_ID}"] .activity-item-body`).first().click();
  await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), REPLY_ID, { timeout: 8000, label: 'the reply the Activity row points at was not rendered' });
  await page.waitForTimeout(3000);   // mounting settles
  assert(await inView(page, REPLY_ID), 'the reply the Activity row points at must be on screen');
  let keys = await rowKeys(page);
  assert(keys.includes(LAST), 'the rows just before the fresh reply must be mounted');
  const firstIdx = EXPECTED.indexOf(keys[0]);
  assert(JSON.stringify(keys) === JSON.stringify(EXPECTED.slice(firstIdx)), `the mounted rows must be the contiguous end of the chat (${keys.length} rows from ${keys[0]})`);
  assert(keys.length <= MAX_MOUNTED, `opening a ${ROWS}-row cached chat from an Activity row put ${keys.length} rows on screen (at most ${MAX_MOUNTED})`);
  log(`Activity row → chat opened on the reply with ${keys.length} rows on screen ✓`);

  // Older history is still there on the way up.
  const box = await page.locator('#transcript').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 60 && (await rowKeys(page)).length < 320; i++) { await page.mouse.wheel(0, -1500); await page.waitForTimeout(150); }
  keys = await rowKeys(page);
  const f2 = EXPECTED.indexOf(keys[0]);
  assert(keys.length >= 320 && JSON.stringify(keys) === JSON.stringify(EXPECTED.slice(f2)), `scrolling up must mount older rows in order (${keys.length} rows from ${keys[0]})`);
  log(`scrolling up from there: ${keys.length} rows, contiguous ✓`);

  // ── 2. A pin, clicked from another chat, on a message 500 rows up ──
  await viewedBack(page);
  await page.evaluate(({ chatId, msgId, text }) => import('/build/pins/store.mjs').then((mod) => mod.pinMessage({ chatId, msgId, role: 'user', text, timestamp: Date.now() })),
    { chatId: SOURCE, msgId: PIN_ID, text: MESSAGES[DEEP].content });
  await page.waitForTimeout(2500);   // the pin's own prewarm fetch (#243) is not the jump
  await page.evaluate(() => { (document.getElementById('btn-pin-drawer-rail') || document.getElementById('btn-pin-drawer'))?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
  await pollUntil(page, (mid) => !!document.querySelector(`#pin-drawer-list .pin-drawer-item[data-msg-id="${mid}"] .pin-item-jump-btn`), PIN_ID, { timeout: 5000, label: 'pin not listed' });
  fetches.length = 0;
  await page.evaluate((mid) => { document.querySelector(`#pin-drawer-list .pin-drawer-item[data-msg-id="${mid}"] .pin-item-jump-btn`).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); }, PIN_ID);
  await pollUntil(page, (k) => { const el = document.querySelector(`#transcript [data-key="${k}"]`); if (!el) return false; const t = document.getElementById('transcript').getBoundingClientRect(); const r = el.getBoundingClientRect(); return r.bottom > t.top && r.top < t.bottom; }, PIN_ID, { timeout: 10000, label: 'the pinned message did not come into view' });
  await page.waitForTimeout(3500);
  assert(await inView(page, PIN_ID), 'the pinned message must stay in view after the jump settles');
  assert(!(await page.evaluate(() => document.querySelector('#transcript .transcript-gap'))), 'a jump inside the cache must not splice a "…" gap');
  assert(fetches.length === 0, `a jump to a cached message asked the server (${fetches.join(' ; ')})`);
  keys = await rowKeys(page);
  const f3 = EXPECTED.indexOf(keys[0]);
  assert(JSON.stringify(keys) === JSON.stringify(EXPECTED.slice(f3)), `rows from the pinned message to the latest must all be mounted in order (${keys.length} from ${keys[0]})`);
  assert(f3 <= DEEP && f3 >= DEEP - 60, `the mount should start just above the pinned message (row ${DEEP}); it starts at row ${f3}`);
  log(`cross-chat pin 500 rows up: landed locally, rows ${f3}…${ROWS - 1} mounted, nothing older ✓`);
}
