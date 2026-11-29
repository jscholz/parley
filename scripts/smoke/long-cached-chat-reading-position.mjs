// In a long cached chat, a reading position far above the latest message
// survives leaving and coming back, a reload, and a reply arriving — and
// from it the reader can keep scrolling up.
//
// The chat mounts only part of its cache at open (transcript/index.ts,
// "Bounded mount"): the window must run from above the saved position
// through the latest message, so the row that was being read comes back
// at the same place, and what was above it is still reachable.
import { waitForReady, openSidebar, clickRow, pollUntil, assert, growTranscriptCache } from './lib.mjs';

export const NAME = 'long-cached-chat-reading-position';
export const DESCRIPTION = 'A reading position 300+ rows up a long cached chat survives switch-away, reload and a live reply; scrolling up continues from it';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:reading-position';
const OTHER = 'parley:reading-position-other';
const ROWS = 600;
const TOL = 6;

function build() {
  const t0 = Math.floor(Date.now() / 1000) - ROWS * 45;
  const messages = [];
  for (let i = 0; i < ROWS; i++) {
    if (i % 2 === 0) messages.push({ role: 'user', content: `question ${i}: what about the ${i}th thing?`, parley_id: `umsg_r${i}`, timestamp: t0 + i * 45 });
    else messages.push({ role: 'assistant', content: `Answer ${i}. ` + 'A sentence of reply text that wraps onto a second line of the bubble. '.repeat(1 + (i % 3)), message_id: `msg_r${i}`, timestamp: t0 + i * 45 });
  }
  return messages;
}
const MESSAGES = build();
const LAST = MESSAGES[ROWS - 1].message_id;
const EXPECTED = MESSAGES.map((m) => m.message_id || m.parley_id);   // before the mock appends a live reply
const isRow = '/^(umsg_r|msg_r)\\d+$/';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'Reading position', source: 'parley', messages: MESSAGES.slice(), lastActiveAt: Date.now() - 1000 });
  mock.addChat(OTHER, { title: 'Elsewhere', source: 'parley', lastActiveAt: Date.now() - 5000, messages: [
    { role: 'user', content: 'hi', parley_id: 'umsg_ro', timestamp: MESSAGES[0].timestamp }, { role: 'assistant', content: 'ELSEWHERE MARKER', message_id: 'msg_ro', timestamp: MESSAGES[0].timestamp + 1 } ] });
  mock.setAutoReplyEnabled?.(false);
}

const eye = (page) => page.evaluate((re) => {
  const rx = new RegExp(re.slice(1, -1));
  const t = document.getElementById('transcript'); const tr = t.getBoundingClientRect();
  for (const el of t.querySelectorAll('[data-key]')) {
    const k = el.getAttribute('data-key'); if (!rx.test(k)) continue;
    const r = el.getBoundingClientRect();
    if (r.top >= tr.top && r.top < tr.bottom) return { key: k, top: Math.round(r.top - tr.top) };
  }
  return null;
}, isRow);
const topOf = (page, key) => page.evaluate((k) => { const el = document.querySelector(`#transcript [data-key="${k}"]`); if (!el) return null; return Math.round(el.getBoundingClientRect().top - document.getElementById('transcript').getBoundingClientRect().top); }, key);
const mounted = (page) => page.evaluate((re) => { const rx = new RegExp(re.slice(1, -1)); return Array.from(document.querySelectorAll('#transcript [data-key]')).map((el) => el.getAttribute('data-key')).filter((k) => rx.test(k)); }, isRow);
const settle = (page) => page.evaluate(() => new Promise((resolve) => {
  const t = document.getElementById('transcript'); let last = t.scrollTop; let same = 0; let n = 0;
  const tick = () => { n++; if (t.scrollTop === last) same++; else { same = 0; last = t.scrollTop; } if (same >= 4 || n > 120) resolve(); else requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}));
const idx = (key) => Number(key.replace(/\D+/g, ''));

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), LAST, { timeout: 15000, label: 'chat did not paint' });
  await page.waitForTimeout(3000);
  assert(await growTranscriptCache(page, CHAT, MESSAGES) === ROWS, 'cache was not grown');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), LAST, { timeout: 15000, label: 'boot resume did not paint' });
  await page.waitForTimeout(6000);

  // Scroll up until the row being read is 300+ rows above the end.
  const box = await page.locator('#transcript').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  let at = await eye(page);
  for (let i = 0; i < 300 && (!at || idx(at.key) > ROWS - 320); i++) { await page.mouse.wheel(0, -900); await settle(page); at = await eye(page); }
  assert(at && idx(at.key) <= ROWS - 320, `could not scroll 320 rows up (reading ${at?.key})`);
  await page.waitForTimeout(1500);   // position save + any mount above settles
  const saved = await eye(page);
  log(`reading ${saved.key} at ${saved.top}px, ${ROWS - idx(saved.key)} rows above the end`);

  const expectBack = async (label, tol = TOL) => {
    await pollUntil(page, (k) => !!document.querySelector(`#transcript [data-key="${k}"]`), saved.key, { timeout: 10000, label: `${label}: the row being read is not on the page` });
    await page.waitForTimeout(3500);   // restore converges, mounting settles
    const top = await topOf(page, saved.key);
    assert(top !== null && Math.abs(top - saved.top) <= tol, `${label}: ${saved.key} came back at ${top}px, was at ${saved.top}px`);
    const keys = await mounted(page);
    assert(keys.includes(LAST), `${label}: the latest message must be mounted (the window runs through the end)`);
    const from = keys.indexOf(saved.key);
    const want = EXPECTED.slice(idx(saved.key));
    assert(JSON.stringify(keys.slice(from)) === JSON.stringify(want), `${label}: rows from the read row to the end are not all present in order (${keys.length - from} of ${want.length})`);
    assert(from >= 12, `${label}: only ${from} rows are mounted above the read row`);
    return keys.length;
  };

  // 1. Leave and come back.
  await openSidebar(page);
  await clickRow(page, OTHER);
  await pollUntil(page, () => /ELSEWHERE MARKER/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 8000, label: 'other chat did not paint' });
  await page.waitForTimeout(800);
  await clickRow(page, CHAT);
  const n1 = await expectBack('switch back');
  log(`switch back: same row, same place; ${n1} rows on screen ✓`);

  // 2. Reload.
  // (The boot snapshot restore used to overwrite the saved position with
  // one measured before layout settled: the row came back one row-height
  // lower — 85 px here — after every reload, bound or no bound.)
  await page.reload({ waitUntil: 'domcontentloaded' });
  const n2 = await expectBack('reload');
  const afterReload = await topOf(page, saved.key);
  log(`reload: same row, same place; ${n2} rows on screen ✓`);

  // 3. A reply arrives while reading up here: it is added at the end and
  //    the read row does not move.
  mock.pushReply(CHAT, 'A REPLY THAT ARRIVED WHILE READING', 'msg_r_live');
  await pollUntil(page, () => /A REPLY THAT ARRIVED WHILE READING/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 8000, label: 'the live reply was not added' });
  await page.waitForTimeout(1500);
  const afterReply = await topOf(page, saved.key);
  assert(afterReply !== null && Math.abs(afterReply - afterReload) <= TOL, `a reply arriving moved the read row from ${afterReload}px to ${afterReply}px`);
  log('a reply arriving leaves the read row where it was ✓');

  // 4. Keep scrolling up from here: older rows come, in order, down to the first.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 400; i++) {
    const before = await eye(page);
    await page.mouse.wheel(0, -900);
    await settle(page);
    if (before) { const t = await topOf(page, before.key); assert(t !== null && t - before.top >= -40 && t - before.top <= 940, `scrolling on up: a 900px wheel step moved ${before.key} by ${t === null ? 'off the page' : t - before.top}px`); }
    const done = await page.evaluate((k) => document.getElementById('transcript').scrollTop === 0 && !!document.querySelector(`#transcript [data-key="${k}"]`), MESSAGES[0].parley_id);
    if (done) break;
  }
  const keys = await mounted(page);
  const want = EXPECTED;
  assert(JSON.stringify(keys) === JSON.stringify(want), `at the top: ${keys.length} of ${want.length} rows, first mismatch at ${keys.findIndex((k, i) => k !== want[i])}`);
  log(`scrolled on to the first message: all ${keys.length} rows present in order ✓`);
}
