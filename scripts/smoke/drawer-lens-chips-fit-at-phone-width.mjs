// Drawer lens chips at phone width (field 2026-11-19: "the sidebar on the
// left on mobile is clipped since we added the bubbles underneath the
// filter box" — Drafts read "Dra"). Two causes: the chip row could not
// wrap, and the drawer's content kept a desktop min-width wider than the
// phone drawer.
//
// 2026-12-16 (spec B2, as the iPhone): the chips stay on ONE row and the row
// scrolls sideways when the drawer is narrow. "Dra" must still never be the
// end of the story: the row says it scrolls (a fade at the right edge,
// `.more`, only while chips are off the edge), scrolling it brings the last
// chip fully inside the drawer, and the drawer's content is no wider than
// the drawer.
import { waitForReady, assert } from './lib.mjs';
export const NAME = 'drawer-lens-chips-fit-at-phone-width';
export const DESCRIPTION = 'lens chips (All · Meetings · Unread · Drafts) sit on one row in the phone drawer; the row scrolls, says so with a fade, and every chip can be brought fully inside';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = true;
const OUT = process.env.LENS_SHOTS || '';
export function MOCK_SETUP(mock) {
  for (let i = 0; i < 6; i++) mock.addChat(`parley:lens-${i}`, { title: `Session ${i}`, messages: [{ role: 'user', content: 'seed', parley_id: `s${i}`, timestamp: Date.now() / 1000 - i * 60 }], lastActiveAt: Date.now() - i * 60000 });
}
export default async function run({ page, log }) {
  await waitForReady(page);
  await page.evaluate(() => { document.getElementById('sb-toggle-mobile')?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
  await page.waitForFunction(() => document.getElementById('sidebar')?.classList.contains('expanded'), null, { timeout: 5000 });
  await page.waitForTimeout(400);
  // The field shape: a count on Unread (widens the chip).
  await page.evaluate(() => { const c = document.querySelector('.sess-lens-chip[data-lens="unread"] .sess-lens-count'); c.textContent = '1'; c.hidden = false; });
  const m = await page.evaluate(() => {
    const row = document.getElementById('sess-lens');
    const sb = document.getElementById('sidebar').getBoundingClientRect();
    const content = document.querySelector('#sidebar .sidebar-content').getBoundingClientRect();
    const chips = Array.from(row.querySelectorAll('.sess-lens-chip')).map((c) => { const r = c.getBoundingClientRect(); return { label: c.textContent.trim(), left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top) }; });
    return { sidebarRight: Math.round(sb.right), contentW: Math.round(content.width), sidebarW: Math.round(sb.width), rowClient: row.clientWidth, rowScroll: row.scrollWidth, rows: new Set(chips.map((c) => c.top)).size, chips };
  });
  log(JSON.stringify(m));
  if (OUT) await page.screenshot({ path: `${OUT}/lens-after.png`, clip: { x: 0, y: 0, width: 420, height: 420 } });
  assert(m.chips.length === 4, 'four lens chips');
  assert(m.rows === 1, `chips on one row, got ${m.rows}`);
  assert(m.contentW <= m.sidebarW, `drawer content must not be wider than the drawer (${m.contentW} > ${m.sidebarW})`);
  for (const c of m.chips) assert(c.left >= 0, `chip "${c.label}" starts inside the drawer`);
  if (m.rowScroll > m.rowClient) {
    // Narrow drawer: the row scrolls and says so, and its end is reachable.
    const fade = await page.evaluate(() => document.getElementById('sess-lens').classList.contains('more'));
    assert(fade, 'an overflowing chip row must show its "more to the right" fade');
    const end = await page.evaluate(() => {
      const row = document.getElementById('sess-lens'); row.scrollLeft = row.scrollWidth;
      return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => {
        const sb = document.getElementById('sidebar').getBoundingClientRect();
        const last = row.querySelector('.sess-lens-chip[data-lens="drafts"]').getBoundingClientRect();
        r({ lastRight: Math.round(last.right), lastLeft: Math.round(last.left), sbRight: Math.round(sb.right), fade: row.classList.contains('more') });
      })));
    });
    assert(end.lastLeft >= 0 && end.lastRight <= end.sbRight, `scrolled to the end, Drafts must be fully inside the drawer: ${JSON.stringify(end)}`);
    assert(!end.fade, 'the fade must go once the row is scrolled to its end');
  } else {
    for (const c of m.chips) assert(c.right <= m.sidebarRight - 4, `chip "${c.label}" must be inside the drawer (right ${c.right} vs drawer ${m.sidebarRight})`);
  }
  log(`chips on ${m.rows} line(s), drawer ${m.sidebarW}px, content ${m.contentW}px ✓`);
}
