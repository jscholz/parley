/**
 * @fileoverview Small DOM pieces shared by the Settings sections that show
 * what the agent has been doing and what it knows — Tasks, Usage, Skills,
 * Memory. One look for all four: filter chips, titled groups of rows, a
 * list that opens to a page with a back button. Styles: `.ins-*` in app.css.
 */
import { icon } from './ui/icons.ts';
import * as backend from './backend.ts';

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

export async function getAdapter(): Promise<any> {
  const mod: any = await import('./proxyClient.ts');
  return (backend as any).adapter ?? mod.proxyClientAdapter;
}

export interface Choice<T extends string | number> { value: T; label: string; count?: number }

/** A row of pill buttons, one active. `kind` picks the look: filter chips or a segmented switch. */
export function choiceRow<T extends string | number>(
  kind: 'chips' | 'segmented', role: string, choices: Choice<T>[], active: T, onPick: (value: T) => void,
): HTMLElement {
  const row = el('div', kind === 'chips' ? 'ins-chips' : 'ins-seg');
  row.dataset.role = role;
  row.setAttribute('role', 'group');
  for (const choice of choices) {
    const btn = el('button', kind === 'chips' ? 'ins-chip' : 'ins-seg-btn');
    btn.type = 'button';
    btn.dataset.value = String(choice.value);
    btn.appendChild(document.createTextNode(choice.label));
    if (choice.count !== undefined) btn.appendChild(el('span', 'ins-chip-count', String(choice.count)));
    const on = choice.value === active;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.onclick = () => { if (choice.value !== active) onPick(choice.value); };
    row.appendChild(btn);
  }
  return row;
}

/** A titled group; rows go in the returned `.ins-list`. */
export function group(host: HTMLElement, title: string): HTMLElement {
  const wrap = el('section', 'ins-group');
  wrap.dataset.group = title;
  wrap.appendChild(el('h4', 'ins-group-title', title));
  const list = el('div', 'ins-list');
  wrap.appendChild(list);
  host.appendChild(wrap);
  return list;
}

/** "Label ........ value" inside an `.ins-list`. `value` may be a control. */
export function fact(list: HTMLElement, label: string, value: string | HTMLElement, role?: string): HTMLElement {
  const row = el('div', 'ins-fact');
  if (role) row.dataset.role = role;
  row.appendChild(el('span', 'ins-fact-label', label));
  if (typeof value === 'string') row.appendChild(el('span', 'ins-fact-value', value));
  else { value.classList.add('ins-fact-value'); row.appendChild(value); }
  list.appendChild(row);
  return row;
}

export function backButton(label: string, onBack: () => void): HTMLButtonElement {
  const btn = el('button', 'ins-back');
  btn.type = 'button';
  btn.dataset.role = 'back';
  const chev = el('span', 'ins-back-chevron');
  chev.innerHTML = icon('back', { size: 18 });
  btn.appendChild(chev);
  btn.appendChild(document.createTextNode(label));
  btn.onclick = onBack;
  return btn;
}

export function note(host: HTMLElement, text: string, role = 'note'): HTMLElement {
  const n = el('div', 'hint ins-note', text);
  n.dataset.role = role;
  host.appendChild(n);
  return n;
}

/** The chevron at the end of a list row that opens a page (the shared
 *  glyph, never a text ›). */
export function chevronEl(): HTMLElement {
  const c = el('span', 'ins-row-chevron');
  c.innerHTML = icon('chevronRight', { size: 16 });
  return c;
}

/** Run `fn` each time `node` comes on screen (its section is picked in the nav, unfolded on a
 *  phone, or the panel opens on it) — these sections fetch when looked at, not on every open. */
export function onShown(node: HTMLElement, fn: () => void): void {
  if (typeof IntersectionObserver === 'undefined') { fn(); return; }
  new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) fn();
  }).observe(node);
}

/** A list→page swap inside one settings section: the page starts at the top of the panel, and
 *  going back returns the list to where it was. */
export function pageScroll(node: HTMLElement): { enter(): void; leave(): void } {
  // Desktop scrolls the content pane; a phone scrolls the whole sheet.
  const scroller = () => node.closest<HTMLElement>(window.innerWidth >= 700 ? '.settings-content' : '.settings-inner');
  let saved = 0;
  return {
    enter() {
      const s = scroller();
      if (!s) return;
      saved = s.scrollTop;
      if (window.innerWidth >= 700) s.scrollTop = 0;
      else node.closest('.settings-group')?.scrollIntoView({ block: 'start' });
    },
    leave() { const s = scroller(); if (s) s.scrollTop = saved; },
  };
}

export function when(seconds: number | null | undefined): string {
  if (!seconds) return '';
  return new Date(seconds * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
