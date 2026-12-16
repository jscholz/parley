// Composer is ONE row by default (2026-12-16, as ChatGPT, Claude's app and
// the iPhone): empty or one line → + · text · mic · call/send inline. It
// becomes two rows (text full width above the buttons) once the text wraps
// at the one-row width or holds a newline, and returns to one row when
// emptied. The row state changes only when the line count can have
// changed: typing within a line flips nothing.
//
//   R1  empty → one row: the text box sits between + and the call button
//   R2  a short line → still one row, and 15 keystrokes flip no class
//   R3  a long line → two rows: the text box above the button row
//   R4  shorten it to one line again → stays two rows (no flip-flop)
//   R5  empty → one row again
//   R6  a newline in a short text → two rows
import { waitForReady, pollUntil, assert } from './lib.mjs';

export const NAME = 'composer-one-row';
export const DESCRIPTION = 'Composer: one row (+ · text · mic · call) when empty or one line; two rows once the text wraps or has a newline; back to one row when emptied; no class churn per keystroke';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

const geo = (page) => page.evaluate(() => {
  const box = document.querySelector('.composer');
  const ta = document.getElementById('composer-input').getBoundingClientRect();
  const plus = document.getElementById('btn-plus').getBoundingClientRect();
  const prim = document.querySelector('.composer-primary').getBoundingClientRect();
  const mid = (r) => r.top + r.height / 2;
  return {
    compact: box.classList.contains('compact'),
    sameRow: Math.abs(mid(ta) - mid(plus)) < 12 && Math.abs(mid(ta) - mid(prim)) < 12 && plus.right <= ta.left + 1 && ta.right <= prim.left + 1,
    textAbove: ta.bottom <= plus.top + 1 && ta.bottom <= prim.top + 1,
    h: Math.round(box.getBoundingClientRect().height),
  };
});

export default async function run({ page, log }) {
  await waitForReady(page);
  const setText = (v) => page.evaluate((t) => { const c = document.getElementById('composer-input'); c.value = t; c.dispatchEvent(new Event('input', { bubbles: true })); }, v);

  await setText('');
  let g = await geo(page);
  assert(g.compact && g.sameRow, `R1: an empty composer is one row: ${JSON.stringify(g)}`);
  log(`R1 empty → one row (${g.h}px) ✓`);

  await page.click('#composer-input');
  await page.evaluate(() => {
    window.__flips = 0;
    new MutationObserver(() => { window.__flips++; }).observe(document.querySelector('.composer'), { attributes: true, attributeFilter: ['class'] });
  });
  await page.keyboard.type('short note here', { delay: 10 });
  g = await geo(page);
  const flips = await page.evaluate(() => window.__flips);
  assert(g.compact && g.sameRow, `R2: one short line stays one row: ${JSON.stringify(g)}`);
  assert(flips === 0, `R2: typing within a line must not touch the row class (${flips} changes)`);
  log('R2 a short line → one row, no class churn ✓');

  await page.keyboard.type(' and then a good deal more text so that the line has to wrap at the one-row width of the composer', { delay: 1 });
  await pollUntil(page, () => !document.querySelector('.composer').classList.contains('compact'), null, { timeout: 2_000, label: 'R3: a wrapping line should make two rows' });
  g = await geo(page);
  assert(g.textAbove, `R3: two rows put the text above the buttons: ${JSON.stringify(g)}`);
  log(`R3 wrap → two rows (${g.h}px) ✓`);

  await setText('short again');
  g = await geo(page);
  assert(!g.compact, `R4: shortening the text keeps two rows until it is emptied: ${JSON.stringify(g)}`);
  log('R4 no flip-flop at the wrap point ✓');

  await setText('');
  g = await geo(page);
  assert(g.compact && g.sameRow, `R5: emptied → one row: ${JSON.stringify(g)}`);
  log('R5 emptied → one row ✓');

  await setText('one\ntwo');
  g = await geo(page);
  assert(!g.compact && g.textAbove, `R6: a newline → two rows: ${JSON.stringify(g)}`);
  await setText('');
  log('R6 a newline → two rows ✓');
}
