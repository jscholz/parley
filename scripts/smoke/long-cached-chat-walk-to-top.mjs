// A long chat held in the local cache can be read all the way back, by
// scrolling, with nothing missing and nothing moving under the eye — and
// without the network.
//
// Written 2026-11-29 BEFORE bounding how much of a cached chat is put on
// screen at open (the whole cache used to mount: 929 rows / 79,000 DOM
// nodes in the field). Whatever is or is not mounted at any moment, these
// hold:
//   1. wheel-scrolling up from the latest message reaches the very first;
//   2. at the top, every cached message is there, once, in order;
//   3. between wheel steps the row being read does not move, and a wheel
//      step never throws it further than the wheel asked;
//   4. none of it needs the server: history requests fail throughout;
//   5. jump-to-latest returns to the live end, and leaving and re-opening
//      the chat lands on the latest message again.
import { waitForReady, openSidebar, clickRow, pollUntil, assert, growTranscriptCache } from './lib.mjs';

export const NAME = 'long-cached-chat-walk-to-top';
export const DESCRIPTION = 'Scrolling up through a long cached chat reaches the first message with every row present in order, the read row still, and no network';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:walk-to-top';
const OTHER = 'parley:walk-to-top-other';
const ROWS = 600;
const WHEEL = 700;

function build() {
  const t0 = Math.floor(Date.now() / 1000) - ROWS * 45;
  const messages = [];
  for (let i = 0; i < ROWS; i++) {
    if (i % 2 === 0) messages.push({ role: 'user', content: `question ${i}: what about the ${i}th thing?`, parley_id: `umsg_w${i}`, timestamp: t0 + i * 45 });
    else messages.push({ role: 'assistant', message_id: `msg_w${i}`, timestamp: t0 + i * 45, content: i % 4 === 1
      ? `Answer ${i}. One paragraph with enough words to wrap across a couple of lines in the bubble, and a [link](https://example.com/${i}).`
      : [`### Point ${i}`, '', `Paragraph about item ${i} with \`code_${i}()\`.`, '', '| a | b |', '|---|---|', `| ${i} | ${i * 2} |`, '', '```js', `const x${i} = ${i};`, '```', '', `- one ${i}`, `- two ${i}`].join('\n') });
  }
  return messages;
}
const MESSAGES = build();
const EXPECTED = MESSAGES.map((m) => m.message_id || m.parley_id);

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'Walk to top', source: 'parley', messages: MESSAGES, lastActiveAt: Date.now() - 1000 });
  mock.addChat(OTHER, { title: 'Elsewhere', source: 'parley', lastActiveAt: Date.now() - 5000, messages: [
    { role: 'user', content: 'hi', parley_id: 'umsg_wo', timestamp: MESSAGES[0].timestamp }, { role: 'assistant', content: 'ELSEWHERE MARKER', message_id: 'msg_wo', timestamp: MESSAGES[0].timestamp + 1 } ] });
  mock.setAutoReplyEnabled?.(false);
}

const LAST = EXPECTED[EXPECTED.length - 1];
const keysInDom = (page) => page.evaluate(() => Array.from(document.querySelectorAll('#transcript [data-key]')).map((el) => el.getAttribute('data-key')).filter((k) => /^(umsg_w|msg_w)\d+$/.test(k)));
/** The first row whose top is inside the transcript's viewport. */
const eye = (page) => page.evaluate(() => {
  const t = document.getElementById('transcript'); const tr = t.getBoundingClientRect();
  for (const el of t.querySelectorAll('[data-key]')) {
    const k = el.getAttribute('data-key'); if (!/^(umsg_w|msg_w)\d+$/.test(k)) continue;
    const r = el.getBoundingClientRect();
    if (r.top >= tr.top && r.top < tr.bottom) return { key: k, top: r.top, scrollTop: t.scrollTop };
  }
  return { key: null, top: 0, scrollTop: t.scrollTop };
});
const topOf = (page, key) => page.evaluate((k) => { const el = document.querySelector(`#transcript [data-key="${k}"]`); return el ? el.getBoundingClientRect().top : null; }, key);
/** Wait until the scroll position has stopped changing for a few frames. */
const settle = (page) => page.evaluate(() => new Promise((resolve) => {
  const t = document.getElementById('transcript'); let last = t.scrollTop; let same = 0; let n = 0;
  const tick = () => { n++; if (t.scrollTop === last) same++; else { same = 0; last = t.scrollTop; } if (same >= 4 || n > 120) resolve(); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}));

export default async function run({ page, log, mock }) {
  const historyRequests = [];
  page.on('request', (r) => { const u = r.url(); if (/\/messages\?/.test(u) && /before=/.test(u) && u.includes(encodeURIComponent(CHAT))) historyRequests.push(u.split('?')[1]); });
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), LAST, { timeout: 15000, label: 'chat did not paint' });
  await page.waitForTimeout(3000);
  const cached = await growTranscriptCache(page, CHAT, MESSAGES);
  assert(cached === ROWS, `cache grown to ${cached} rows, wanted ${ROWS}`);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), LAST, { timeout: 15000, label: 'boot resume did not paint' });
  await page.waitForTimeout(6000);   // boot settles (mount, scroll restore)
  const lastVisible = () => page.evaluate((k) => { const el = document.querySelector(`#transcript [data-key="${k}"]`); const t = document.getElementById('transcript').getBoundingClientRect(); if (!el) return false; const r = el.getBoundingClientRect(); return r.bottom > t.top && r.top < t.bottom; }, LAST);
  assert(await lastVisible(), 'the chat must open on its latest message');

  // From here on the server refuses history: the walk is served locally.
  mock.setMessageFailure(CHAT, 503);
  historyRequests.length = 0;

  const box = await page.locator('#transcript').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  let steps = 0; let worstThrow = 0; let worstDrift = 0; let atTopFor = 0;
  const mountedOverTime = [];
  for (; steps < 400; steps++) {
    const before = await eye(page);
    await page.mouse.wheel(0, -WHEEL);
    await settle(page);
    if (before.key) {
      const t = await topOf(page, before.key);
      assert(t !== null, `step ${steps}: the row being read (${before.key}) left the page`);
      const moved = t - before.top;
      worstThrow = Math.max(worstThrow, moved - WHEEL, -moved);
      assert(moved >= -40 && moved <= WHEEL + 40, `step ${steps}: a ${WHEEL}px wheel step moved the read row ${before.key} by ${Math.round(moved)}px`);
    }
    const mid = await eye(page);
    await page.waitForTimeout(220);   // quiet: more history may mount above meanwhile
    if (mid.key) {
      const t = await topOf(page, mid.key);
      assert(t !== null, `step ${steps}: the row being read (${mid.key}) left the page while idle`);
      const drift = Math.abs(t - mid.top);
      worstDrift = Math.max(worstDrift, drift);
      assert(drift <= 6, `step ${steps}: with no input the read row ${mid.key} moved ${drift.toFixed(1)}px`);
    }
    if (steps % 10 === 0) mountedOverTime.push((await keysInDom(page)).length);
    const st = await page.evaluate(() => document.getElementById('transcript').scrollTop);
    const first = await page.evaluate((k) => !!document.querySelector(`#transcript [data-key="${k}"]`), EXPECTED[0]);
    if (st === 0 && first) { if (++atTopFor >= 2) break; } else atTopFor = 0;
  }
  log(`walked to the top in ${steps} wheel steps; rows on screen over time ${mountedOverTime.join('→')}`);
  log(`worst overthrow past the wheel ${Math.round(worstThrow)}px; worst idle drift ${worstDrift.toFixed(1)}px`);
  const keys = await keysInDom(page);
  assert(keys.length === EXPECTED.length, `at the top the page holds ${keys.length} of ${EXPECTED.length} messages`);
  const firstWrong = keys.findIndex((k, i) => k !== EXPECTED[i]);
  assert(firstWrong < 0, `messages out of order or duplicated at position ${firstWrong}: got ${keys[firstWrong]}, wanted ${EXPECTED[firstWrong]}`);
  log(`all ${keys.length} messages present, once, in order ✓`);
  assert(historyRequests.length === 0, `the walk asked the server for history ${historyRequests.length} times (${historyRequests.slice(0, 3).join(' ; ')})`);
  assert(!(await page.evaluate(() => document.querySelector('#transcript-edge-loader.visible'))), 'a loading spinner is still showing at the top');
  log('no history requests during the walk ✓');
  mock.setMessageFailure(CHAT, 0);

  // Back to the live end — clicked straight after a scroll-up, as a hand
  // does while trackpad momentum is still running. The view must reach the
  // end and the arrow must go away on the first click.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.evaluate(() => { const t = document.getElementById('transcript'); t.scrollTop = 4000; });
  await page.waitForTimeout(400);
  await page.mouse.wheel(0, -200);
  await page.waitForTimeout(60);
  await page.click('#scroll-to-bottom');
  const atEnd = (k) => { const el = document.querySelector(`#transcript [data-key="${k}"]`); const t = document.getElementById('transcript'); if (!el) return false; const r = el.getBoundingClientRect(); const tr = t.getBoundingClientRect(); return r.bottom <= tr.bottom + 1 && r.bottom > tr.top && !document.getElementById('scroll-to-bottom').classList.contains('visible'); };
  await pollUntil(page, atEnd, LAST, { timeout: 6000, label: 'one click on jump-to-latest right after a scroll-up did not reach the end and hide the arrow' });
  await page.waitForTimeout(1200);
  assert(await page.evaluate(atEnd, LAST), 'the view must stay at the end, arrow hidden, after the jump settles');
  log('jump-to-latest straight after a scroll-up: at the end, arrow hidden, one click ✓');

  // Leave and come back: latest message again, and still complete on a
  // second walk's worth of scrolling is covered above — here only the landing.
  await openSidebar(page);
  await clickRow(page, OTHER);
  await pollUntil(page, () => /ELSEWHERE MARKER/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 8000, label: 'other chat did not paint' });
  await page.waitForTimeout(800);
  await clickRow(page, CHAT);
  await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), LAST, { timeout: 8000, label: 'long chat did not re-open' });
  await page.waitForTimeout(2500);
  assert(await lastVisible(), 're-opening the chat must land on its latest message');
  log('re-open lands on the latest message ✓');
}
