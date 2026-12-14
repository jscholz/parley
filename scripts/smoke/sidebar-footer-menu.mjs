// Scenario: the sidebar footer is ONE row that opens a menu (2026-12-14).
//
// The footer used to be three rows — Refresh, About, Settings. They are now
// items of a popover opened from the identity row (#sb-account). This pins:
//   1. Expanded sidebar: one row in the footer; the menu is closed; the row
//      names the agent and the app.
//   2. Click opens the menu above the row, fully on screen, with every old
//      action present as a menuitem (Settings, About, Refresh) under its
//      original id; click outside closes it.
//   3. Keyboard: Enter opens on the first item, arrows move and wrap, End
//      jumps, Esc closes and returns focus to the row.
//   4. Each item still does its job: Settings opens the panel; About opens
//      the info panel.
//   5. Collapsed rail: the row is still there (icon only) and the menu still
//      opens on screen, wider than the rail.
//   6. Phone width: the menu stays inside the viewport.
import { waitForReady, assert } from './lib.mjs';

export const NAME = 'sidebar-footer-menu';
export const DESCRIPTION = 'sidebar footer: one identity row opens a keyboard-navigable menu holding Settings / About / Refresh';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(_mock) { /* defaults */ }

const menuState = (page) => page.evaluate(() => {
  const m = document.getElementById('sb-menu');
  const o = document.getElementById('sb-account');
  const r = m.getBoundingClientRect();
  const a = o.getBoundingClientRect();
  return {
    open: !m.hidden, expanded: o.getAttribute('aria-expanded'),
    rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width },
    anchorTop: a.top, anchorWidth: a.width, vw: window.innerWidth, vh: window.innerHeight,
    items: Array.from(m.querySelectorAll('[role="menuitem"]')).filter((el) => el.offsetParent !== null).map((el) => el.id),
    active: document.activeElement?.id || '',
  };
});
const onScreen = (s) => s.rect.left >= 0 && s.rect.top >= 0 && s.rect.right <= s.vw && s.rect.bottom <= s.vh;
const waitOpen = (page, open) => page.waitForFunction((o) => document.getElementById('sb-menu').hidden === !o, open, { timeout: 2000 });

export default async function run({ page, log }) {
  await waitForReady(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  const expand = async (want) => {
    const is = await page.evaluate(() => document.getElementById('sidebar').classList.contains('expanded'));
    if (is !== want) await page.click('#sb-toggle');
    await page.waitForFunction((w) => document.getElementById('sidebar').classList.contains('expanded') === w, want, { timeout: 3000 });
  };

  // ── 1. One row, menu closed ──
  await expand(true);
  const footer = await page.evaluate(() => ({
    buttons: Array.from(document.querySelectorAll('.sidebar-bottom > *')).map((el) => el.id),
    haspopup: document.getElementById('sb-account').getAttribute('aria-haspopup'),
    name: document.getElementById('sb-account-name').textContent,
    app: document.getElementById('sb-account-app').textContent,
    role: document.getElementById('sb-menu').getAttribute('role'),
  }));
  assert(footer.buttons.length === 1 && footer.buttons[0] === 'sb-account', `footer is one row: ${JSON.stringify(footer.buttons)}`);
  assert(footer.haspopup === 'menu' && footer.role === 'menu', `menu button / menu roles: ${JSON.stringify(footer)}`);
  assert(footer.name && footer.app, `row names the agent and the app: ${JSON.stringify(footer)}`);
  let s = await menuState(page);
  assert(!s.open && s.expanded === 'false', 'menu starts closed');

  // ── 2. Click opens above the row, on screen; click outside closes ──
  await page.click('#sb-account');
  await waitOpen(page, true);
  s = await menuState(page);
  assert(s.expanded === 'true', 'aria-expanded follows the menu');
  assert(onScreen(s), `menu on screen: ${JSON.stringify(s.rect)}`);
  assert(s.rect.bottom <= s.anchorTop, `menu sits above the row (${s.rect.bottom} <= ${s.anchorTop})`);
  for (const id of ['sb-settings', 'sb-info', 'btn-refresh']) assert(s.items.includes(id), `menu keeps the ${id} action: ${JSON.stringify(s.items)}`);
  await page.mouse.click(900, 300);
  await waitOpen(page, false);
  log('click opens above the row; click outside closes ✓');

  // ── 3. Keyboard ──
  await page.focus('#sb-account');
  await page.keyboard.press('Enter');
  await waitOpen(page, true);
  s = await menuState(page);
  assert(s.active === s.items[0], `Enter opens on the first item (${s.active})`);
  await page.keyboard.press('ArrowDown');
  assert((await menuState(page)).active === s.items[1], 'ArrowDown moves to the next item');
  await page.keyboard.press('End');
  assert((await menuState(page)).active === s.items[s.items.length - 1], 'End jumps to the last item');
  await page.keyboard.press('ArrowDown');
  assert((await menuState(page)).active === s.items[0], 'ArrowDown wraps to the first item');
  await page.keyboard.press('Escape');
  await waitOpen(page, false);
  s = await menuState(page);
  assert(s.active === 'sb-account', `Esc returns focus to the row (${s.active})`);
  const settingsStayedShut = await page.evaluate(() => !document.getElementById('settings').classList.contains('on'));
  assert(settingsStayedShut, 'Esc on the menu opens nothing');
  await page.keyboard.press('Space');
  await waitOpen(page, true);
  await page.keyboard.press('Escape');
  await waitOpen(page, false);
  log('Enter/Space open, arrows wrap, End jumps, Esc closes and restores focus ✓');

  // ── 4. Items act ──
  await page.click('#sb-account');
  await page.click('#sb-menu #sb-info');
  await page.waitForFunction(() => !document.getElementById('info-panel').classList.contains('hidden'), null, { timeout: 2000 });
  assert(!(await menuState(page)).open, 'choosing an item closes the menu');
  await page.click('#info-close');
  await page.click('#sb-account');
  await page.click('#sb-menu #sb-settings');
  await page.waitForFunction(() => document.getElementById('settings').classList.contains('on'), null, { timeout: 2000 });
  // Straight away, no settle: the Esc must reach the dialog the item opened,
  // not the menu it came from (focus used to linger on the hidden item).
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.getElementById('settings').classList.contains('on'), null, { timeout: 2000 });
  log('About and Settings open from the menu ✓');

  // ── 5. Collapsed rail ──
  await expand(false);
  await page.click('#sb-account');
  await waitOpen(page, true);
  s = await menuState(page);
  assert(onScreen(s) && s.rect.width > s.anchorWidth + 100, `rail: menu on screen and wider than the rail: ${JSON.stringify(s)}`);
  assert(s.items.includes('sb-settings'), 'rail: Settings is in the menu');
  await page.keyboard.press('Escape');
  await waitOpen(page, false);
  log(`rail: menu ${Math.round(s.rect.width)}px from a ${Math.round(s.anchorWidth)}px row ✓`);

  // ── 6. Phone width ──
  await page.setViewportSize({ width: 360, height: 740 });
  await page.evaluate(() => { const sb = document.getElementById('sidebar'); if (!sb.classList.contains('expanded')) (document.querySelector('#sb-toggle-mobile') || document.querySelector('#sb-toggle')).click(); });
  await page.waitForFunction(() => document.getElementById('sidebar').classList.contains('expanded'), null, { timeout: 3000 });
  await page.waitForTimeout(350);   // the drawer's slide
  await page.evaluate(() => document.getElementById('sb-account').click());
  await waitOpen(page, true);
  s = await menuState(page);
  assert(onScreen(s), `phone: menu inside the viewport: ${JSON.stringify(s.rect)} in ${s.vw}x${s.vh}`);
  assert(!s.items.includes('sb-hotkeys'), 'phone: no keyboard-shortcuts item');
  log('phone: menu stays on screen ✓');
}
