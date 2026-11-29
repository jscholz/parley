// Deep in a long cached chat: a pin jump lands on a message far above the
// latest one without asking the server for it, the live end stays one
// click away, and keyboard highlight mode can walk up to an old message
// and mark the chat unread from there.
//
// Written 2026-11-29 BEFORE bounding how much of a cached chat is put on
// screen at open: a cached message that is not on screen must still be a
// local jump (no `?around=` round trip, no "…" gap spliced in), and ↑ must
// keep going past whatever happens to be mounted.
import { waitForReady, openSidebar, clickRow, pollUntil, assert, growTranscriptCache } from './lib.mjs';

export const NAME = 'long-cached-chat-jumps-and-highlight';
export const DESCRIPTION = 'In a long cached chat a pin jump to a far-up message is local and lands; ↑ highlight walks far up and U marks unread there';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:deep-jumps';
const ROWS = 600;
const DEEP = 60;      // index of the pinned message: 540 rows above the end
const WALK_TO = 351;  // assistant row ~250 rows above the end, reached with ↑

function build() {
  const t0 = Math.floor(Date.now() / 1000) - ROWS * 45;
  const messages = [];
  for (let i = 0; i < ROWS; i++) {
    if (i % 2 === 0) messages.push({ role: 'user', content: `question ${i}: what about the ${i}th thing?`, parley_id: `umsg_j${i}`, timestamp: t0 + i * 45 });
    else messages.push({ role: 'assistant', content: `Answer ${i}. One paragraph with enough words to wrap across a couple of lines in the bubble.`, message_id: `msg_j${i}`, timestamp: t0 + i * 45 });
  }
  return messages;
}
const MESSAGES = build();
const LAST = MESSAGES[ROWS - 1].message_id;
const PIN_ID = MESSAGES[DEEP].parley_id;

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'Deep jumps', source: 'parley', messages: MESSAGES, lastActiveAt: Date.now() - 1000 });
  mock.setAutoReplyEnabled?.(false);
}

const inView = (page, key) => page.evaluate((k) => {
  const el = document.querySelector(`#transcript [data-key="${k}"]`); if (!el) return null;
  const t = document.getElementById('transcript').getBoundingClientRect(); const r = el.getBoundingClientRect();
  return { top: Math.round(r.top - t.top), visible: r.bottom > t.top && r.top < t.bottom };
}, key);

export default async function run({ page, log }) {
  const around = [];
  page.on('request', (r) => { const u = r.url(); if (/\/messages\?/.test(u) && /around=|before=/.test(u)) around.push(u.split('?')[1]); });
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), LAST, { timeout: 15000, label: 'chat did not paint' });
  await page.waitForTimeout(3000);
  assert(await growTranscriptCache(page, CHAT, MESSAGES) === ROWS, 'cache was not grown');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), LAST, { timeout: 15000, label: 'boot resume did not paint' });
  await page.waitForTimeout(6000);
  around.length = 0;

  // ── 1. Pin jump to a message 540 rows up ──
  await page.evaluate(({ chatId, msgId, text }) => import('/build/pins/store.mjs').then((mod) => mod.pinMessage({ chatId, msgId, role: 'user', text, timestamp: Date.now() })),
    { chatId: CHAT, msgId: PIN_ID, text: MESSAGES[DEEP].content });
  await page.waitForTimeout(2000);   // the pin's own prewarm fetch (#243) is not the jump
  await page.evaluate(() => { (document.getElementById('btn-pin-drawer-rail') || document.getElementById('btn-pin-drawer'))?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
  await pollUntil(page, (mid) => !!document.querySelector(`#pin-drawer-list .pin-drawer-item[data-msg-id="${mid}"] .pin-item-jump-btn`), PIN_ID, { timeout: 5000, label: 'pin not listed' });
  around.length = 0;
  await page.evaluate((mid) => { document.querySelector(`#pin-drawer-list .pin-drawer-item[data-msg-id="${mid}"] .pin-item-jump-btn`).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); }, PIN_ID);
  await pollUntil(page, (k) => { const el = document.querySelector(`#transcript [data-key="${k}"]`); if (!el) return false; const t = document.getElementById('transcript').getBoundingClientRect(); const r = el.getBoundingClientRect(); return r.bottom > t.top && r.top < t.bottom; }, PIN_ID, { timeout: 8000, label: 'the pinned message did not come into view' });
  await page.waitForTimeout(1500);
  const landed = await inView(page, PIN_ID);
  assert(landed?.visible, `the pinned message must stay in view after the jump settles: ${JSON.stringify(landed)}`);
  assert(around.length === 0, `a jump to a cached message asked the server (${around.join(' ; ')})`);
  assert(!(await page.evaluate(() => document.querySelector('#transcript .transcript-gap'))), 'a jump inside the cache must not splice a "…" gap');
  // Its neighbours are there too: the rows right after it, in order.
  const after = await page.evaluate((k) => { const out = []; let n = document.querySelector(`#transcript [data-key="${k}"]`); while (n && out.length < 6) { const key = n.getAttribute?.('data-key'); if (key && /^(umsg_j|msg_j)/.test(key)) out.push(key); n = n.nextElementSibling; } return out; }, PIN_ID);
  const want = MESSAGES.slice(DEEP, DEEP + 6).map((m) => m.message_id || m.parley_id);
  assert(JSON.stringify(after) === JSON.stringify(want), `rows after the pinned message: ${after.join(',')} (wanted ${want.join(',')})`);
  log(`pin jump 540 rows up landed locally (${landed.top}px from the top), neighbours in order ✓`);

  // The live end is one click away.
  await page.click('#scroll-to-bottom');
  await pollUntil(page, (k) => { const el = document.querySelector(`#transcript [data-key="${k}"]`); const t = document.getElementById('transcript'); if (!el) return false; const r = el.getBoundingClientRect(); const tr = t.getBoundingClientRect(); return r.bottom <= tr.bottom + 1 && r.bottom > tr.top && !document.getElementById('scroll-to-bottom').classList.contains('visible'); }, LAST, { timeout: 6000, label: 'jump-to-latest did not reach the end' });
  log('jump-to-latest reaches the end ✓');

  // ── 2. Fresh open at the end, then ↑ far up and U ──
  await page.reload({ waitUntil: 'domcontentloaded' });
  await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), LAST, { timeout: 15000, label: 'second boot did not paint' });
  await page.waitForTimeout(6000);
  await page.focus('#composer-input');
  const target = MESSAGES[WALK_TO].message_id;
  let hl = null; let presses = 0; let stuck = 0; let prev = null;
  while (hl !== target && presses < 900 && stuck < 40) {
    await page.keyboard.press('ArrowUp');
    presses++;
    hl = await page.evaluate(() => document.querySelector('#transcript .transcript-highlight')?.dataset.messageId || null);
    if (hl === prev) { stuck++; await page.waitForTimeout(120); } else stuck = 0;
    prev = hl;
  }
  assert(hl === target, `↑ should walk up to ${target}; stopped at ${hl} after ${presses} presses`);
  await page.keyboard.press('u');
  await pollUntil(page, () => !!document.querySelector('#transcript .unread-divider'), null, { timeout: 3000, label: 'no "New" divider after U' });
  const next = await page.evaluate(() => { let n = document.querySelector('#transcript .unread-divider').nextElementSibling; while (n && !n.matches('.line[data-message-id]')) n = n.nextElementSibling; return n?.dataset.messageId || null; });
  assert(next === target, `the "New" divider must sit right above ${target}, it is above ${next}`);
  log(`↑ walked ${presses} presses up to ${target}; U put the "New" divider above it ✓`);
}
