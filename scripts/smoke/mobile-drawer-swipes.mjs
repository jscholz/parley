// Mobile drawer swipe invariants (left sidebar + right pin drawer):
//   1. Each drawer can be opened + closed independently via swipe
//   2. Both can overlap (one over the other) and dismissed in either
//      order without the underlying drawer mis-handling the gesture
//   3. Closing one doesn't affect the state of the other
//
// Mobile coverage is gated behind the `MOBILE` scenario flag in
// lib.mjs — exercises the iPhone-shape harness.
//
// Swipe simulation: synthesizes pointerdown / pointermove / pointerup
// events at the window level since the gesture handlers
// (sidebarSwipe.ts, pinDrawerSwipe.ts) listen on `window`. Multiple
// pointermove steps so the velocity calc has signal.

import {
  waitForReady, assert,
} from './lib.mjs';

export const NAME = 'mobile-drawer-swipes';
export const DESCRIPTION = 'mobile: left sidebar + right pin drawer swipe-to-open/close, separately and overlapping';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = true;

export function MOCK_SETUP(_mock) { /* defaults */ }

/** Synthesize a horizontal swipe by dispatching pointer events.
 *  Events fire on the element at the start coordinate (via
 *  elementFromPoint) so handlers' `target.contains` checks see a
 *  realistic target — pure window-dispatch breaks `sidebar.contains
 *  (e.target)` because e.target is `null` on synthetic window events.
 *  Events also bubble to window where the gesture handlers listen. */
async function swipe(page, fromX, toX, y, steps = 8) {
  await page.evaluate(({ fromX, toX, y, steps }) => {
    const dx = (toX - fromX) / steps;
    const startTarget = document.elementFromPoint(fromX, y) || document.body;
    const opts = (x) => ({
      pointerId: 1,
      pointerType: 'touch',
      isPrimary: true,
      clientX: x,
      clientY: y,
      bubbles: true,
      cancelable: true,
    });
    startTarget.dispatchEvent(new PointerEvent('pointerdown', opts(fromX)));
    for (let i = 1; i <= steps; i++) {
      const x = fromX + dx * i;
      startTarget.dispatchEvent(new PointerEvent('pointermove', opts(x)));
    }
    startTarget.dispatchEvent(new PointerEvent('pointerup', opts(toX)));
  }, { fromX, toX, y, steps });
  await page.waitForTimeout(300);  // let snap animation finish
}

async function sidebarOpen(page) {
  return page.evaluate(() => !!document.getElementById('sidebar')?.classList.contains('expanded'));
}

async function pinOpen(page) {
  return page.evaluate(() => !document.getElementById('pin-drawer')?.classList.contains('collapsed'));
}

async function forceCloseBoth(page) {
  // Reset state between phases via direct class manipulation — clicks
  // would trigger the gesture handlers we're testing.
  await page.evaluate(() => {
    document.getElementById('sidebar')?.classList.remove('expanded');
    document.body.classList.remove('sidebar-expanded');
    document.getElementById('pin-drawer')?.classList.add('collapsed');
    document.body.classList.remove('pin-drawer-open');
  });
  await page.waitForTimeout(100);
}

async function openSidebarViaSwipe(page) {
  // Drag left-to-right from the LEFT edge. y=400 is mid-screen
  // (390x844 viewport), avoiding header/composer touch targets.
  await swipe(page, 20, 250, 400, 10);
}

async function closeSidebarViaSwipe(page) {
  // Drag right-to-left starting inside the sidebar.
  await swipe(page, 200, 20, 400, 10);
}

async function openPinDrawerViaToggle(page) {
  // The toolbar right-drawer toggle is .mobile-only; tap it. (Was
  // #btn-pin-drawer until the 2026-07-09 mobile header consolidation
  // merged the per-tab pin + bell buttons into one #btn-right-drawer
  // that opens the drawer at its last-active tab — pins by default.
  // See src/pins/drawer.ts "Header drawer-toggle" wiring.)
  await page.evaluate(() => {
    document.getElementById('btn-right-drawer')?.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true }),
    );
  });
  await page.waitForTimeout(200);
}

async function openPinDrawerViaSwipe(page) {
  // Drag right-to-left from the right side of the viewport. Mirrors
  // the sidebar's open-from-anywhere on the left. Drawer width is
  // ~320 on a 390 viewport, so a 250→50 swipe (200px right-to-left)
  // comfortably crosses the widthPx/3 commit threshold.
  await swipe(page, 250, 50, 400, 10);
}

async function closePinDrawerViaSwipe(page) {
  // Drag left-to-right starting inside the pin drawer (right side).
  // The shelf is a full-width sheet on a phone (2026-12-16), 390px on
  // an iPhone viewport: a close-swipe needs > 130px (widthPx/3).
  // 200→380 = 180px, comfortably past the threshold.
  await swipe(page, 200, 380, 400, 10);
}

export default async function run({ page, log }) {
  await waitForReady(page);
  await forceCloseBoth(page);

  // ── Phase 1: sidebar alone ───────────────────────────────────────
  log('phase 1: sidebar alone');
  assert(!(await sidebarOpen(page)), `pre-1: sidebar should start closed`);
  await openSidebarViaSwipe(page);
  assert(await sidebarOpen(page), `phase 1: swipe should open sidebar`);
  log(`  sidebar opened via swipe ✓`);
  await closeSidebarViaSwipe(page);
  assert(!(await sidebarOpen(page)), `phase 1: swipe should close sidebar`);
  log(`  sidebar closed via swipe ✓`);

  // ── Phase 2: pin drawer alone ────────────────────────────────────
  log('phase 2: pin drawer alone');
  await forceCloseBoth(page);
  assert(!(await pinOpen(page)), `pre-2: pin drawer should start closed`);
  // 2a. Open via toolbar tap (the discoverable affordance).
  await openPinDrawerViaToggle(page);
  assert(await pinOpen(page), `phase 2: tap toggle should open pin drawer`);
  log(`  pin drawer opened via toggle ✓`);
  await closePinDrawerViaSwipe(page);
  assert(!(await pinOpen(page)), `phase 2: swipe should close pin drawer`);
  log(`  pin drawer closed via swipe ✓`);
  // 2b. Open via swipe (right-to-left). This is the new "symmetric
  // with the left sidebar's open-from-anywhere" capability.
  await openPinDrawerViaSwipe(page);
  assert(await pinOpen(page), `phase 2b: right-to-left swipe should open pin drawer`);
  log(`  pin drawer opened via swipe ✓`);
  await closePinDrawerViaSwipe(page);
  assert(!(await pinOpen(page)), `phase 2b: swipe close after swipe open`);
  log(`  pin drawer closed via swipe (after swipe-open) ✓`);

  // ── Phase 3: sidebar first, then pin drawer ─────────────────────
  log('phase 3: sidebar first, then pin drawer (overlap)');
  await forceCloseBoth(page);
  await openSidebarViaSwipe(page);
  await openPinDrawerViaToggle(page);
  assert(await sidebarOpen(page), `phase 3: sidebar should still be open`);
  assert(await pinOpen(page), `phase 3: pin drawer should be open`);
  // Close pin drawer with swipe — should NOT close the sidebar
  // (gesture target is inside #pin-drawer, sidebar swipe handler
  // bails on that per the 4b54287 fix).
  await closePinDrawerViaSwipe(page);
  assert(!(await pinOpen(page)), `phase 3: pin drawer should close after swipe`);
  assert(await sidebarOpen(page), `phase 3: sidebar should remain open after pin close`);
  log(`  pin closed, sidebar still open ✓`);
  // Now close sidebar — pin drawer already closed, nothing to interfere.
  await closeSidebarViaSwipe(page);
  assert(!(await sidebarOpen(page)), `phase 3: sidebar should close after swipe`);
  log(`  sidebar closed cleanly ✓`);

  // ── Phase 3b: short close-swipe (1/3 threshold) ──────────────────
  // Regression guard: typical swipes landed at dx~120 v~0.5 and
  // snapped back open under the stricter widthPx/2 rule. Lower
  // threshold to widthPx/3 — a flick should close, not a full
  // deliberate half-drag.
  log('phase 3b: short close-swipe should commit at widthPx/3');
  await forceCloseBoth(page);
  await openPinDrawerViaToggle(page);
  assert(await pinOpen(page), `pre-3b: pin drawer should open via toggle`);
  // 200→340 = 140px on the 390px sheet = widthPx/3 (130) + buffer.
  // Pre-fix this would snap back; post-fix it should close.
  await swipe(page, 200, 340, 400, 10);
  assert(!(await pinOpen(page)),
    `phase 3b: short close-swipe should commit at widthPx/3`);
  log(`  short swipe (dx=140, ~1/3) closed drawer ✓`);

  // ── Phase 3c: the sheet's Done dismisses ──────────────────────
  // Since 2026-12-16 the shelf is a full-screen sheet on a phone (the
  // iPhone's ShelfSheet): there is no "outside" left to tap, so the
  // explicit Done is the close (the audit's "phone close" finding).
  log('phase 3c: Done dismisses the sheet');
  await forceCloseBoth(page);
  await openPinDrawerViaToggle(page);
  assert(await pinOpen(page), `pre-3c: pin drawer should open via toggle`);
  const covers = await page.evaluate(() => document.getElementById('pin-drawer').getBoundingClientRect().width >= window.innerWidth - 1);
  assert(covers, 'phase 3c: the phone shelf should be a full-width sheet');
  await page.tap('#right-drawer-done');
  await page.waitForTimeout(300);
  assert(!(await pinOpen(page)),
    `phase 3c: Done should close the sheet`);
  log(`  Done closed the sheet ✓`);

  // ── Phase 4: sheet first, then a sidebar swipe ─────────────────
  // The phone shelf is a full-screen sheet since 2026-12-16, so nothing
  // of the chat is left to swipe the sidebar out from: a left-to-right
  // drag lands on the sheet and closes IT (the sheet owns the gesture),
  // and never leaves the two overlapped half-open.
  log('phase 4: sheet open, a left-to-right swipe closes the sheet');
  await forceCloseBoth(page);
  await openPinDrawerViaToggle(page);
  assert(await pinOpen(page), `pre-4: pin drawer should open via toggle`);
  await openSidebarViaSwipe(page);
  assert(!(await pinOpen(page)), `phase 4: the swipe should close the sheet`);
  assert(!(await sidebarOpen(page)), `phase 4: the swipe must not also open the sidebar under it`);
  log(`  sheet closed by the swipe, sidebar untouched ✓`);
  // And with the sheet gone the same swipe opens the sidebar as usual.
  await openSidebarViaSwipe(page);
  assert(await sidebarOpen(page), `phase 4: sidebar should open once the sheet is closed`);
  await closeSidebarViaSwipe(page);
  assert(!(await sidebarOpen(page)), `phase 4: sidebar should close`);
  log(`  sidebar opens/closes normally afterwards ✓`);
}
