/**
 * @fileoverview The composer's + menu (spec C1, 2026-12-16; the iPhone
 * composer's Menu): Photos & files, Camera (touch only), Record a meeting
 * in this chat.
 *
 * This module owns only the menu's open/close behaviour — the button,
 * outside-click and Esc dismissal, arrow-key movement between items, and
 * closing after any item is chosen. What each item DOES stays with its
 * owner: main.ts wires #btn-attach / #btn-camera to their file inputs,
 * src/capture/pill.ts wires #plus-menu-record-meeting.
 */

export interface PlusMenu {
  open(): void;
  close(): void;
  isOpen(): boolean;
}

function items(menu: HTMLElement): HTMLButtonElement[] {
  return Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    .filter((b) => !b.disabled && b.offsetParent !== null);
}

/** Wire the + button and its menu. Returns null when the composer has
 *  no + menu (a trimmed shell). Idempotent per element. */
export function initPlusMenu(
  btn: HTMLButtonElement | null = document.getElementById('btn-plus') as HTMLButtonElement | null,
  menu: HTMLElement | null = document.getElementById('plus-menu'),
): PlusMenu | null {
  if (!btn || !menu) return null;
  if (btn.dataset.plusMenuWired === '1') return makeApi(btn, menu);
  btn.dataset.plusMenuWired = '1';
  const api = makeApi(btn, menu);

  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (api.isOpen()) api.close();
    else {
      api.open();
      // Keyboard users land on the first item; a pointer click leaves
      // focus where it is (no ring on a mouse-opened menu).
      if ((e as MouseEvent).detail === 0) items(menu)[0]?.focus();
    }
  });
  // Any chosen item closes the menu. Capture phase, so the item's own
  // handler (which may open a file picker) still runs after.
  menu.addEventListener('click', (e) => {
    const item = (e.target as Element | null)?.closest('[role="menuitem"]') as HTMLButtonElement | null;
    if (item && !item.disabled) api.close();
  }, true);
  document.addEventListener('click', (e) => {
    if (!api.isOpen()) return;
    const t = e.target as Node;
    if (menu.contains(t) || btn.contains(t)) return;
    api.close();
  }, true);
  menu.addEventListener('keydown', (e) => {
    const list = items(menu);
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length]?.focus(); }
    else if (e.key === 'Home') { e.preventDefault(); list[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); list[list.length - 1]?.focus(); }
    else if (e.key === 'Tab') api.close();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !api.isOpen()) return;
    api.close();
    btn.focus();
  });
  return api;
}

function makeApi(btn: HTMLButtonElement, menu: HTMLElement): PlusMenu {
  return {
    open() {
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
    },
    close() {
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    },
    isOpen() { return !menu.hidden; },
  };
}

/** Offer the meeting chooser a place beside the composer trigger. */
export function onRecordMeeting(select: (anchor: HTMLElement | null) => void): void {
  document.getElementById('plus-menu-record-meeting')?.addEventListener('click', () => {
    select(document.getElementById('btn-plus'));
  });
}
