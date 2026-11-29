// Growing or shrinking the composer must not write anything on <html> or
// <body>.
//
// Field 2026-11-29 (responsiveness watch, his Mac): every Shift+Enter,
// paste and line-deleting Backspace spent 115–180 ms in forced
// style+layout — "lags almost a second" in a burst. The composer's height
// was published as `--composer-height` on document.documentElement. A
// custom property on the root is inherited by every element, so each
// resize re-styled the whole document: 79,000 nodes in a five-hour-old tab
// with 922 rows, and with Chrome's accessibility mode on (assistive tools
// switch it on) the accessibility tree was refreshed for all of it. Rig,
// 400 rows, accessibility on: 152 ms per new line before, 7 ms after.
//
// The two elements that position themselves off the composer's height
// (jump-to-latest button, bottom edge loader) now carry the variable
// themselves. This smoke pins the general rule, not just that variable:
// while typing, adding lines and deleting them, the style attribute of
// <html> and <body> does not change at all.
//
// (Run with SMOKE_EXTRA_ARGS=--force-renderer-accessibility to see the
// cost side; this scenario asserts the cause.)

import { waitForReady, openSidebar, clickRow, assert } from './lib.mjs';

export const NAME = 'composer-resize-never-restyles-the-document';
export const DESCRIPTION = 'Typing, adding and deleting lines in the composer writes no style on <html>/<body>; the jump button carries the composer height itself';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'mock-composer-restyle';

export function MOCK_SETUP(mock) {
  const messages = [];
  for (let i = 0; i < 30; i++) messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `row ${i} — `.repeat(30), message_id: `cr-${i}`, parley_id: `cr-${i}`, timestamp: Date.now() / 1000 - (30 - i) * 60 });
  mock.addChat(CHAT, { title: 'Composer restyle', source: 'parley', messages, lastActiveAt: Date.now() - 60_000 });
}

export default async function run({ page, log }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await page.waitForSelector('#transcript .line[data-key="cr-29"]', { timeout: 8000 });
  await page.waitForTimeout(800);

  await page.evaluate(() => {
    window.__rootWrites = [];
    const mo = new MutationObserver((ms) => { for (const m of ms) window.__rootWrites.push(`${m.target.nodeName.toLowerCase()} style: ${m.oldValue ?? ''} → ${m.target.getAttribute('style') ?? ''}`); });
    for (const el of [document.documentElement, document.body]) mo.observe(el, { attributes: true, attributeFilter: ['style'], attributeOldValue: true });
    document.getElementById('composer-input').focus();
  });
  const geom = () => page.evaluate(() => ({
    composerH: Math.round(document.querySelector('.composer').getBoundingClientRect().height),
    textareaH: document.getElementById('composer-input').style.height,
    btnVar: document.getElementById('scroll-to-bottom').style.getPropertyValue('--composer-height'),
    rootVar: document.documentElement.style.getPropertyValue('--composer-height'),
  }));

  await page.keyboard.type('first line');
  const one = await geom();
  for (let i = 0; i < 4; i++) { await page.keyboard.press('Shift+Enter'); await page.keyboard.type(`line ${i + 2}`); }
  await page.waitForTimeout(150);
  const tall = await geom();
  assert(tall.composerH > one.composerH + 30, `setup: four new lines should grow the composer (${one.composerH} → ${tall.composerH})`);
  assert(tall.btnVar === `${tall.composerH}px`, `the jump button must carry the composer's height itself: var=${JSON.stringify(tall.btnVar)} composer=${tall.composerH}px`);
  assert(tall.rootVar === '', `--composer-height is back on the root (${tall.rootVar}): every composer resize will re-style the whole document`);
  log(`grew ${one.composerH} → ${tall.composerH}px; button carries ${tall.btnVar}, root carries nothing ✓`);

  for (let i = 0; i < 40; i++) await page.keyboard.press('Backspace');
  await page.waitForTimeout(150);
  const short = await geom();
  assert(short.composerH < tall.composerH - 30, `deleting lines should shrink the composer (${tall.composerH} → ${short.composerH})`);
  assert(short.btnVar === `${short.composerH}px`, `the button must track a shrinking composer too: var=${short.btnVar} composer=${short.composerH}px`);

  const writes = await page.evaluate(() => window.__rootWrites);
  assert(writes.length === 0, `typing / resizing the composer wrote style on the document root ${writes.length} time(s) — a document-wide restyle per keystroke:\n      ${writes.slice(0, 4).join('\n      ')}`);
  log('no style written on <html>/<body> while typing, adding and deleting lines ✓');
}
