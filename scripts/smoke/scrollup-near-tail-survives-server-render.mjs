// A small scroll-up near the tail of a chat must survive every later
// re-render of that chat (field 2026-11-29: "I tried scrolling up in a
// long session and on my first three rolls of the wheel, when I let go, it
// jumped back to the bottom, then finally proceeded — felt like a caching
// effect").
//
// Mechanism: reopening a chat paints the cache, then the server copy lands
// (seconds later for a long session, and again for each backfill stage)
// and replaySessionMessages re-applies the SAVED scroll position. The save
// recorded `atBottom` with the generous 300px "pinned" geometry, so a
// reader parked 120px above the tail was saved as "at the bottom" and each
// staged render restored them to the bottom — until they got past 300px.
// The #202 gesture gate only covered re-renders within 1.5s of the gesture.
//
// Fix under test (src/chat.ts, LIVE_EDGE_PX): following the bottom is a
// LATCH with hysteresis. An upward gesture drops it; only returning to the
// true edge sets it again; and that latch — not geometry — is what is
// saved as `atBottom`.
//
//   A. Reopen a chat whose server copy moved on, wheel up ~120px (inside
//      the old 300px zone), wait past the 1.5s gesture gate; the delayed
//      server render must leave the bubble being read where it is.
//   B. Wheel back to the bottom → following resumes (the latch is not
//      sticky).

import { waitForReady, openSidebar, clickRow, assert, pollUntil } from './lib.mjs';

export const NAME = 'scrollup-near-tail-survives-server-render';
export const DESCRIPTION = 'A small scroll-up near the tail of a reopened chat is not yanked back to the bottom when the slower server copy re-renders it';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'mock-near-tail';
const OTHER = 'mock-near-tail-other';
const SERVER_DELAY_MS = 2600;   // > the 1.5s gesture gate
const para = (n, seed) => Array.from({ length: n }, (_, i) => `Paragraph ${i} of row ${seed}: the useful comparison is not which method scores highest on a benchmark but which keeps working when the deployment changes underneath it.`).join('\n\n');
let BASE = [];

export function MOCK_SETUP(mock) {
  const messages = [];
  for (let i = 0; i < 80; i++) {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    messages.push({ role, content: para(role === 'user' ? 1 + (i % 3) : 2 + ((i * 7) % 6), i), message_id: `nt-${i}`, parley_id: `nt-${i}`, timestamp: Date.now() / 1000 - (80 - i) * 90 });
  }
  BASE = messages;
  mock.addChat(CHAT, { title: 'Near-tail reader', source: 'parley', messages, lastActiveAt: Date.now() - 60_000 });
  mock.addChat(OTHER, { title: 'Somewhere else', source: 'parley', messages: [
    { role: 'user', content: 'other', message_id: 'nto-1', parley_id: 'nto-1', timestamp: Date.now() / 1000 - 500 },
    { role: 'assistant', content: 'other reply', message_id: 'nto-2', parley_id: 'nto-2', timestamp: Date.now() / 1000 - 499 }], lastActiveAt: Date.now() - 120_000 });
}

const state = (page) => page.evaluate(async () => {
  const t = document.getElementById('transcript'); const c = await import('/build/chat.mjs');
  const ct = t.getBoundingClientRect().top;
  const first = [...t.querySelectorAll('.line[data-key]')].find((el) => el.getBoundingClientRect().bottom > ct + 1);
  return { fromBottom: Math.round(t.scrollHeight - t.scrollTop - t.clientHeight), pinned: c.isPinnedToBottom(),
    anchorKey: first?.getAttribute('data-key') ?? null, anchorTop: first ? Math.round(first.getBoundingClientRect().top - ct) : null,
    rows: t.querySelectorAll('.line[data-key]').length };
});

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSidebar(page);
  // Visit once (cache + a saved at-the-bottom position), then leave.
  await clickRow(page, CHAT);
  await page.waitForSelector('#transcript .line[data-key="nt-79"]', { timeout: 8000 });
  await page.waitForTimeout(1500);
  await clickRow(page, OTHER);
  await page.waitForSelector('#transcript .line[data-key="nto-2"]', { timeout: 8000 });
  await page.waitForTimeout(600);
  // The server copy moved on while we were away, and the link is slow.
  mock.addChat(CHAT, { title: 'Near-tail reader', source: 'parley', lastActiveAt: Date.now() - 5_000, messages: [...BASE,
    { role: 'user', content: 'a question asked from another device', message_id: 'nt-80', parley_id: 'nt-80', timestamp: Date.now() / 1000 - 30 },
    { role: 'assistant', content: para(3, 81), message_id: 'nt-81', parley_id: 'nt-81', timestamp: Date.now() / 1000 - 20 }] });
  mock.setMessageDelay(CHAT, SERVER_DELAY_MS);

  // ── A ────────────────────────────────────────────────────────────────
  await clickRow(page, CHAT);
  await page.waitForSelector('#transcript .line[data-key="nt-79"]', { timeout: 8000 });   // cache paint
  await page.waitForTimeout(300);
  const box = await page.locator('#transcript').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let k = 0; k < 3; k++) { await page.mouse.wheel(0, -40); await page.waitForTimeout(30); }
  await page.waitForTimeout(200);
  const parked = await state(page);
  assert(parked.fromBottom > 60 && parked.fromBottom < 300,
    `setup: should be parked a little above the tail, inside the old 300px zone; fromBottom=${parked.fromBottom}`);
  assert(parked.pinned === false, 'an upward wheel must drop the follow latch');
  log(`parked ${parked.fromBottom}px above the tail on ${parked.anchorKey} (top=${parked.anchorTop})`);

  // The delayed server render lands (the new exchange appears) — poll for it.
  await pollUntil(page, () => !!document.querySelector('#transcript .line[data-key="nt-81"]'), undefined,
    { timeout: SERVER_DELAY_MS + 6000, label: 'the delayed server copy never rendered' });
  await page.waitForTimeout(700);   // let any restore loop finish
  const after = await state(page);
  log(`after the server render: fromBottom=${after.fromBottom} pinned=${after.pinned} first visible ${after.anchorKey} (top=${after.anchorTop})`);
  assert(after.anchorKey === parked.anchorKey && Math.abs(after.anchorTop - parked.anchorTop) <= 6,
    `the server render moved the reader: was on ${parked.anchorKey}@${parked.anchorTop}px, now ${after.anchorKey}@${after.anchorTop}px`);
  assert(after.fromBottom >= parked.fromBottom - 5,
    `yanked toward the bottom by the server render: fromBottom ${parked.fromBottom} → ${after.fromBottom}`);
  assert(after.pinned === false, 'still reading above the tail — the latch must stay dropped');
  log('A ✓ the delayed server render left the reading position alone');

  // ── B ────────────────────────────────────────────────────────────────
  for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, 400); await page.waitForTimeout(20); }
  await pollUntil(page, async () => (await import('/build/chat.mjs')).isPinnedToBottom(), undefined,
    { label: 'returning to the bottom did not re-latch following' });
  const streaming = mock.streamReply(CHAT, 'follow me to the bottom please. '.repeat(24), { chunks: 6, intervalMs: 120 });
  await page.waitForTimeout(1300);
  const following = await state(page);
  await streaming;
  assert(following.fromBottom <= 40, `back at the bottom, a streaming reply must be followed; fromBottom=${following.fromBottom}`);
  log('B ✓ returning to the bottom follows again');
}
