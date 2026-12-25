// The unread count on the collapsed rail's mark must be fully visible: the
// rail clips its overflow, and a chip hung past the toggle's right edge was
// cut (a two-digit count lost its last digit's edge; reported twice).

import { waitForReady, assert } from './lib.mjs';

export const NAME = 'rail-unread-badge-unclipped';
export const DESCRIPTION = 'Collapsed rail: the unread chip (1, 2 and 3 characters) lies inside the rail and nothing covers it';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export default async function run({ page, log }) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await waitForReady(page);
  for (const text of ['3', '13', '99+']) {
    const r = await page.evaluate((t) => {
      const sb = document.getElementById('sidebar');
      sb.classList.add('collapsed'); sb.classList.remove('expanded');
      document.body.classList.remove('sidebar-expanded');
      const chip = document.getElementById('sb-toggle-count');
      chip.hidden = false; chip.textContent = t;
      const c = chip.getBoundingClientRect();
      let clip = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
      for (let e = chip.parentElement; e; e = e.parentElement) {
        const s = getComputedStyle(e);
        if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
        const b = e.getBoundingClientRect();
        clip = { left: Math.max(clip.left, b.left), top: Math.max(clip.top, b.top), right: Math.min(clip.right, b.right), bottom: Math.min(clip.bottom, b.bottom) };
      }
      // The chip ignores the pointer, so hit-test through it at its corners' insets.
      const covered = [[c.left + 1, c.top + 1], [c.right - 1, c.top + 1], [c.left + 1, c.bottom - 1], [c.right - 1, c.bottom - 1]]
        .filter(([x, y]) => { const top = document.elementFromPoint(x, y); return !top || !document.getElementById('sidebar').contains(top); }).length;
      return { chip: [c.left, c.top, c.right, c.bottom], clip, covered, width: c.width };
    }, text);
    const [l, t, rr, b] = r.chip;
    assert(r.width >= 17, `"${text}": the chip is shown (width ${r.width})`);
    assert(l >= r.clip.left && t >= r.clip.top && rr <= r.clip.right && b <= r.clip.bottom,
      `"${text}": the chip [${r.chip.map(Math.round)}] lies inside what its ancestors show ${JSON.stringify(r.clip)}`);
    assert(r.covered === 0, `"${text}": nothing outside the rail covers the chip's corners (${r.covered} covered)`);
    log(`"${text}" fully visible ✓`);
  }
}
