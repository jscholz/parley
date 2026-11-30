// A panel's width is a share of the window: resizing the window re-applies
// it — once per frame, however many resize events arrive, and with no
// write at all when the width in px did not change.
//
// Field 2026-11-30 (responsiveness watch, his Mac, 950 rows on screen):
// the resize handler ran per resize EVENT and per panel, each writing a
// root custom property (a whole-document restyle) and then reading layout:
// a 57–206 ms forced layout per event, inside frames of 1.5–4 s while the
// window was being resized.
import { waitForReady, openSidebar, pollUntil, assert } from './lib.mjs';

export const NAME = 'panel-width-follows-window-resize';
export const DESCRIPTION = 'The sidebar keeps its share of the window across a resize, with at most one root-style write per frame and none when nothing changed';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const KEY = 'parley.sidebarWidth.v3';
const sidebarVar = (page) => page.evaluate(() => parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width')) || 0);

export default async function run({ page, log }) {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.addInitScript((k) => { try { localStorage.setItem(k, JSON.stringify({ px: 400, frac: 0.25 })); } catch {} }, KEY);
  await waitForReady(page);
  await openSidebar(page);
  await pollUntil(page, () => parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width')) > 0, null, { timeout: 5000, label: 'sidebar width was never applied' });
  assert(await sidebarVar(page) === 400, `a quarter of a 1600px window is 400px, got ${await sidebarVar(page)}`);

  // Count writes to the root element's style from here on.
  await page.evaluate(() => {
    window.__rootWrites = 0;
    new MutationObserver((ms) => { window.__rootWrites += ms.length; }).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
  });

  // 1. The window narrows: the panel keeps its share.
  await page.setViewportSize({ width: 1280, height: 900 });
  await pollUntil(page, () => parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width')) === 320, null, { timeout: 3000, label: 'the sidebar did not follow the window to a quarter of 1280px' });
  log('1600 → 1280: sidebar 400 → 320 px ✓');

  // 2. Thirty resize events in one frame cost one pass, and when the width
  //    in px is unchanged, no write.
  await page.waitForTimeout(200);
  const burst = await page.evaluate(async () => {
    window.__rootWrites = 0;
    for (let i = 0; i < 30; i++) window.dispatchEvent(new Event('resize'));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 50));
    return window.__rootWrites;
  });
  assert(burst === 0, `30 resize events with the window unchanged wrote the root style ${burst} times (must be 0)`);
  log('30 resize events, nothing changed: no root-style write ✓');

  // 3. A window being dragged: every resize event sees a different width.
  //    Thirty of them inside one frame are applied once, as the last value.
  const changed = await page.evaluate(async (k) => {
    window.__rootWrites = 0;
    for (let i = 0; i < 30; i++) {
      localStorage.setItem(k, JSON.stringify({ px: 330 + i * 2, frac: (330 + i * 2) / 1280 }));
      window.dispatchEvent(new Event('resize'));
    }
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    await new Promise((r) => setTimeout(r, 50));
    return { writes: window.__rootWrites, w: parseFloat(document.documentElement.style.getPropertyValue('--sidebar-width')) };
  }, KEY);
  assert(changed.w === 388, `the last width (388px) should be the one applied, got ${changed.w}`);
  assert(changed.writes >= 1 && changed.writes <= 2, `30 resize events in one frame wrote the root style ${changed.writes} times (once per frame expected)`);
  log(`30 resize events in one frame, each a new width: ${changed.writes} root-style write(s), last value applied ✓`);
}
