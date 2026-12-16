// Regression guard for the iOS unread-badge mispositioning bug: the
// unread "N" chip on the mobile toolbar button rendered floating at
// the viewport's top-right corner instead of pinned to its icon.
//
// Root cause class: `.pin-count-banner` is `position:absolute;
// top:-2px; right:-2px`, so it positions against its nearest positioned
// ancestor — and the position:relative rule has TWICE been left naming
// buttons that no longer exist (604b63a: #btn-pin-drawer only;
// field 2026-07-11: the rule still named the REMOVED pin/bell header
// buttons after the header consolidation, so the consolidated
// #btn-right-drawer badge escaped to the viewport again). This smoke
// pins the CURRENT host pair (#btn-right-drawer / #right-drawer-count);
// when chrome buttons get renamed, this smoke failing at setup is the
// signal to re-point it — that's by design, it guards the pair that
// actually renders.
//
// This smoke shows the badge (the CSS position is structural and
// independent of the count logic, which unread-badges-single-source
// covers) and asserts its rect is anchored to the button's
// top-right corner — NOT escaped to the viewport. The pre-fix CSS puts
// the badge's top at ~-2px (above the toolbar) while the button sits
// well below the top edge, so the top-alignment check is the
// discriminator that fails on the regression.
//
// MOBILE=true → 390x844 + mobile UA so the `.mobile-only` toolbar
// buttons get `display:flex` (they're `display:none` on desktop).

import { waitForReady, assert } from './lib.mjs';

export const NAME = 'badge-geometry';
export const DESCRIPTION = 'header badges (shelf approvals, drawer-toggle unread) stay pinned to their buttons (not floating at viewport top-right) on mobile';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = true;

export default async function run({ page, log }) {
  await waitForReady(page);

  // Force the badge visible + measure both rects. We toggle the DOM
  // directly rather than driving the unread-count path because the CSS
  // position rule is what we're pinning, not the count wiring.
  // Two header badges since 2026-12-16 (spec A1–A3): approvals on the
  // shelf (#btn-right-drawer / #right-drawer-count) and chat unread on the
  // drawer toggle (#sb-toggle-mobile / #chat-unread-count). Both must sit
  // on their own button's corner.
  for (const [btnId, badgeId] of [['btn-right-drawer', 'right-drawer-count'], ['sb-toggle-mobile', 'chat-unread-count']]) {
    const geo = await page.evaluate(([btnId, badgeId]) => {
      const btn = document.getElementById(btnId);
      const badge = document.getElementById(badgeId);
      if (!btn) return { err: `${btnId} not found` };
      if (!badge) return { err: `${badgeId} not found` };
      badge.hidden = false;
      badge.textContent = '2';
      const b = btn.getBoundingClientRect();
      const g = badge.getBoundingClientRect();
      return {
        btn: { top: b.top, right: b.right, bottom: b.bottom, left: b.left, w: b.width, h: b.height },
        badge: { top: g.top, right: g.right, bottom: g.bottom, left: g.left, w: g.width, h: g.height },
      };
    }, [btnId, badgeId]);

    assert(!geo.err, `setup: ${geo.err}`);
    log(`${btnId} rect: ${JSON.stringify(geo.btn)}`);
    log(`${badgeId} rect: ${JSON.stringify(geo.badge)}`);
    assert(geo.btn.w > 0 && geo.btn.h > 0,
      `${btnId} not laid out (rect ${JSON.stringify(geo.btn)}) — is the phone header rendered?`);
    assert(geo.badge.w > 0 && geo.badge.h > 0,
      `${badgeId} not laid out (rect ${JSON.stringify(geo.badge)})`);

    // Anchored to the button's top-right corner: each edge within a few
    // px of the corner (the escaped regression floated at the viewport top).
    const TOL = 8;
    const dRight = Math.abs(geo.badge.right - geo.btn.right);
    const dTop = Math.abs(geo.badge.top - geo.btn.top);
    log(`${badgeId}: Δright=${dRight.toFixed(1)}px Δtop=${dTop.toFixed(1)}px (tolerance ${TOL}px)`);
    assert(dTop <= TOL,
      `${badgeId} escaped vertically: badge.top=${geo.badge.top.toFixed(1)} vs button.top=${geo.btn.top.toFixed(1)} (Δ${dTop.toFixed(1)}px > ${TOL}px).`);
    assert(dRight <= TOL,
      `${badgeId} escaped horizontally: badge.right=${geo.badge.right.toFixed(1)} vs button.right=${geo.btn.right.toFixed(1)} (Δ${dRight.toFixed(1)}px > ${TOL}px).`);
  }

  log('PASS: header badges anchored to their buttons.');
}
