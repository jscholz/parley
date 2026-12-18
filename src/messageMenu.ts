/**
 * @fileoverview The message ⋯ menu (spec D1, 2026-12-16).
 *
 * Agent reply: copy · save · speak · mark unread · ⋯ (fork) · time.
 * Your message: copy · ⋯ (save, rewind, fork) · ticks · time.
 * ("Save" is a bookmark since 2026-12-18; the store/API still say pin.)
 *
 * A body-level popover anchored to the ⋯ button: transcript rows clip
 * (content-visibility, the scroller's overflow), so the menu is portalled
 * and fixed to the viewport, flipping above the button when there is no
 * room below — the same placement rule as the drawer's row menu.
 * Closes on an item, a press outside, Escape (focus returns to ⋯), or
 * when the ⋯ scrolls out of view (it follows the ⋯ until then). ↑/↓ move
 * between items.
 */

import { icon, type GlyphName } from './ui/icons.ts';

export interface MessageMenuItem {
  id: string;
  label: string;
  icon: GlyphName;
  run: () => void;
}

let openMenu: { el: HTMLElement; close: () => void } | null = null;

export function closeMessageMenu(): void {
  openMenu?.close();
}

export function isMessageMenuOpen(): boolean {
  return !!openMenu;
}

/** Open the menu for `anchor` (the row's ⋯). A second press on the same
 *  ⋯ closes it. */
export function openMessageMenu(anchor: HTMLElement, items: MessageMenuItem[]): void {
  const wasSame = openMenu && anchor.getAttribute('aria-expanded') === 'true';
  closeMessageMenu();
  if (wasSame || !items.length) return;
  const menu = document.createElement('div');
  menu.className = 'msg-menu';
  menu.setAttribute('role', 'menu');
  for (const it of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'msg-menu-item';
    b.setAttribute('role', 'menuitem');
    b.dataset.action = it.id;
    b.innerHTML = icon(it.icon, { size: 16 });
    const label = document.createElement('span');
    label.textContent = it.label;
    b.appendChild(label);
    b.onclick = (e) => { e.stopPropagation(); close(); it.run(); };
    menu.appendChild(b);
  }
  menu.addEventListener('click', (e) => e.stopPropagation());
  document.body.appendChild(menu);
  anchor.setAttribute('aria-expanded', 'true');
  anchor.closest('.line')?.classList.add('menu-open');

  const margin = 8;
  const place = () => {
    const r = anchor.getBoundingClientRect();
    const h = menu.offsetHeight;
    const w = menu.offsetWidth;
    let top = r.bottom + 4;
    if (top + h > window.innerHeight - margin) top = Math.max(margin, r.top - h - 4);
    // Hang toward the free side: a user row's ⋯ sits at the right, an
    // agent row's at the left.
    let left = r.left;
    if (left + w > window.innerWidth - margin) left = Math.max(margin, r.right - w);
    menu.style.top = `${Math.round(top)}px`;
    menu.style.left = `${Math.round(left)}px`;
  };
  place();
  // The transcript can move under an open menu (a reply streaming in, the
  // follow-bottom settle): the menu follows its ⋯, and closes only when
  // the ⋯ has left the viewport.
  const onScroll = () => {
    const r = anchor.getBoundingClientRect();
    if (!anchor.isConnected || r.bottom < 0 || r.top > window.innerHeight) { close(); return; }
    place();
  };

  const buttons = () => Array.from(menu.querySelectorAll<HTMLButtonElement>('.msg-menu-item'));
  const onOutside = (e: Event) => {
    if (menu.contains(e.target as Node) || anchor.contains(e.target as Node)) return;
    close();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      close();
      anchor.focus({ preventScroll: true });
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); e.stopPropagation();
      const list = buttons();
      const i = list.indexOf(document.activeElement as HTMLButtonElement);
      const next = e.key === 'ArrowDown' ? (i + 1) % list.length : (i - 1 + list.length) % list.length;
      list[next]?.focus();
    }
  };
  const scroller = anchor.closest('#transcript');
  function close() {
    menu.remove();
    anchor.setAttribute('aria-expanded', 'false');
    anchor.closest('.line')?.classList.remove('menu-open');
    document.removeEventListener('pointerdown', onOutside, true);
    document.removeEventListener('keydown', onKey, true);
    scroller?.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', close);
    if (openMenu?.el === menu) openMenu = null;
  }
  openMenu = { el: menu, close };
  document.addEventListener('pointerdown', onOutside, true);
  document.addEventListener('keydown', onKey, true);
  scroller?.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', close);
  // Keyboard users land in the menu; a pointer press keeps focus where it was.
  if (anchor.matches(':focus-visible')) buttons()[0]?.focus();
}
