/**
 * @fileoverview Sidebar footer: one identity row that opens a menu.
 *
 * The footer used to be three rows (Refresh, About, Settings). It is now one
 * row naming the agent and the app (#sb-account) and a popover (#sb-menu)
 * holding those actions as menu items — the items keep the old buttons' ids,
 * so whoever binds `#sb-settings` / `#sb-info` / `#btn-refresh` is unaffected
 * and this module never needs to know what an item does.
 *
 * The menu is a body-level, position:fixed element placed against the row on
 * open: the sidebar is 48px wide as a rail and an off-canvas drawer on a
 * phone, either of which would clip an in-flow popover.
 *
 * Keyboard (WAI-ARIA menu button): Enter / Space / ArrowDown on the row open
 * it on the first item, ArrowUp on the last; inside, arrows wrap, Home/End
 * jump, a letter jumps to the next item starting with it, Esc closes and
 * returns focus to the row, Tab closes. A click outside closes.
 */

import { getAgentLabel, getAppName } from './config.ts';
import { apiHost } from './apiBase.ts';

const GAP = 6;       // px between the row and the menu
const EDGE = 8;      // px kept clear of the viewport edge
const MIN_WIDTH = 248;

let opener: HTMLElement | null = null;
let menu: HTMLElement | null = null;

function items(): HTMLElement[] {
  if (!menu) return [];
  return Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    .filter((el) => el.offsetParent !== null && !el.hasAttribute('disabled'));
}

export function isOpen(): boolean { return !!menu && !menu.hidden; }

/** Pure placement: above the opener, left-aligned to it, kept on screen.
 *  Exported for the unit test. */
export function placeMenu(
  anchor: { left: number; top: number; bottom: number; width: number },
  size: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number; width: number } {
  const width = Math.min(Math.max(anchor.width, MIN_WIDTH, size.width), viewport.width - 2 * EDGE);
  const left = Math.max(EDGE, Math.min(anchor.left, viewport.width - EDGE - width));
  let top = anchor.top - GAP - size.height;
  // No room above (a very short window): drop below, then clamp.
  if (top < EDGE) top = Math.min(anchor.bottom + GAP, viewport.height - EDGE - size.height);
  return { left, top: Math.max(EDGE, top), width };
}

function position(): void {
  if (!menu || !opener) return;
  menu.style.width = '';
  const a = opener.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const p = placeMenu(a, { width: m.width, height: m.height }, { width: window.innerWidth, height: window.innerHeight });
  menu.style.left = `${p.left}px`;
  menu.style.top = `${p.top}px`;
  menu.style.width = `${p.width}px`;
}

export function open(focus: 'first' | 'last' | 'none' = 'none'): void {
  if (!menu || !opener || isOpen()) return;
  menu.hidden = false;
  opener.setAttribute('aria-expanded', 'true');
  position();
  const list = items();
  if (focus === 'first') list[0]?.focus();
  else if (focus === 'last') list[list.length - 1]?.focus();
}

export function close(returnFocus = false): void {
  if (!menu || !opener || !isOpen()) return;
  // Focus must not stay on an item of a hidden menu: Chromium keeps it there
  // for a moment, and the next key press (Esc to close the dialog the item
  // just opened) would be delivered to the menu instead of that dialog.
  const held = document.activeElement as HTMLElement | null;
  menu.hidden = true;
  opener.setAttribute('aria-expanded', 'false');
  if (returnFocus) opener.focus();
  else if (held && menu.contains(held)) held.blur();
}

function move(delta: number): void {
  const list = items();
  if (!list.length) return;
  const i = list.indexOf(document.activeElement as HTMLElement);
  const next = i < 0 ? (delta > 0 ? 0 : list.length - 1) : (i + delta + list.length) % list.length;
  list[next].focus();
}

/** The row's two words and the menu's top line. Called at init and again
 *  whenever the deployment config lands (the agent label comes from it). */
export function applyIdentity(): void {
  const agent = getAgentLabel();
  const app = getAppName();
  const name = document.getElementById('sb-account-name');
  const appEl = document.getElementById('sb-account-app');
  const head = document.getElementById('sb-menu-head');
  if (name) name.textContent = agent;
  // Match the account initial in the mobile drawer.
  const initial = document.getElementById('sb-account-initial');
  if (initial) initial.textContent = (agent.trim()[0] || 'P').toUpperCase();
  if (appEl) appEl.textContent = app;
  if (opener) opener.title = `${agent} · ${app} — menu`;
  if (head) {
    let host = '';
    try { host = apiHost(); } catch { /* no server picked yet */ }
    head.textContent = host ? `${app} · ${host}` : app;
  }
}

export function init(opts: { onHotkeys?: () => void; hotkeysShortcut?: string; settingsShortcut?: string } = {}): void {
  opener = document.getElementById('sb-account');
  menu = document.getElementById('sb-menu');
  if (!opener || !menu) return;
  applyIdentity();

  const settingsKbd = document.getElementById('sb-settings-kbd');
  if (settingsKbd) settingsKbd.textContent = opts.settingsShortcut || '';

  const hk = document.getElementById('sb-hotkeys');
  if (hk) {
    if (opts.onHotkeys) hk.addEventListener('click', () => opts.onHotkeys?.());
    else hk.remove();
    const kbd = document.getElementById('sb-hotkeys-kbd');
    if (kbd) kbd.textContent = opts.hotkeysShortcut || '';
  }

  opener.addEventListener('click', (e) => {
    e.stopPropagation();
    if (isOpen()) close(); else open(e.detail === 0 ? 'first' : 'none');   // detail 0 = keyboard activation
  });
  opener.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (isOpen()) move(e.key === 'ArrowDown' ? 1 : -1);
      else open(e.key === 'ArrowDown' ? 'first' : 'last');
    } else if (e.key === 'Escape' && isOpen()) {
      e.preventDefault(); e.stopPropagation();
      close(true);
    }
  });
  menu.addEventListener('keydown', (e) => {
    if (!isOpen()) return;
    switch (e.key) {
      case 'ArrowDown': e.preventDefault(); move(1); break;
      case 'ArrowUp': e.preventDefault(); move(-1); break;
      case 'Home': e.preventDefault(); items()[0]?.focus(); break;
      case 'End': { e.preventDefault(); const l = items(); l[l.length - 1]?.focus(); break; }
      case 'Escape': e.preventDefault(); e.stopPropagation(); close(true); break;
      case 'Tab': close(); break;
      default:
        if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
          const list = items();
          const from = list.indexOf(document.activeElement as HTMLElement);
          const hit = [...list.slice(from + 1), ...list.slice(0, from + 1)]
            .find((el) => (el.textContent || '').trim().toLowerCase().startsWith(e.key.toLowerCase()));
          if (hit) { e.preventDefault(); hit.focus(); }
        }
    }
  });
  // An item acts through its own handler (bound elsewhere, by id); the menu
  // only has to get out of the way. Capture phase, so the menu is already
  // closed when that handler opens a dialog and moves focus.
  menu.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('[role="menuitem"]')) close();
  }, true);
  document.addEventListener('pointerdown', (e) => {
    if (!isOpen()) return;
    const t = e.target as Node;
    if (menu!.contains(t) || opener!.contains(t)) return;
    close();
  }, true);
  window.addEventListener('resize', () => { if (isOpen()) position(); });
  window.addEventListener('blur', () => close());
}
