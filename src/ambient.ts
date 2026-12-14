/**
 * @fileoverview Ambient clock — the time (and timezone) at the foot of the
 * right-hand rail. Two states:
 *   - compact  (rail): time + timezone
 *   - expanded (drawer open): time + the date
 *
 * Hidden on mobile via CSS media query. (It also showed the weather until
 * 2026-12-14; the /weather proxy went with it.)
 */

import { escapeHtml } from './util/dom.ts';

/** Short timezone label for the clock (e.g. "BST", "EDT", "GMT+1").
 *  Recomputed per render so DST transitions are reflected. */
function tzAbbrev(now: Date): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(now);
    return parts.find((p) => p.type === 'timeZoneName')?.value || '';
  } catch { return ''; }
}

/** @type {HTMLElement|null} */
let rootEl = null;
let tickTimer = null;

/** External callbacks injected at init time. When `isExpandedRef` is
 *  supplied the widget reads expand state from there (instead of its
 *  own localStorage var) and clicks call `onClick` instead of mutating
 *  local state. This is how the right-side pin drawer integrates the
 *  widget — clicking the clock expands the DRAWER, not just the widget.
 *  Both refs are optional so the legacy floating-pill mode keeps
 *  working for hosts that don't supply them. */
let isExpandedRef: (() => boolean) | null = null;
let onClickRef: (() => void) | null = null;

/** Expanded state persisted to localStorage — used only when no
 *  external isExpandedRef is supplied (legacy floating-widget mode).
 *  Same pattern the sidebar uses for its own collapsed-pref. */
const AMBIENT_PREF_KEY = 'parley.ambient.expanded';
let localExpanded = (() => {
  try { return localStorage.getItem(AMBIENT_PREF_KEY) === '1'; } catch { return false; }
})();
function isExpanded(): boolean {
  return isExpandedRef ? isExpandedRef() : localExpanded;
}

/** Initialize the ambient clock.
 *
 *  Two modes (controlled by `opts`):
 *    - Legacy floating pill: omit opts. The widget mounts as a fixed
 *      element on document.body and owns its own expand state.
 *    - In-drawer: pass `mount` + `isExpanded` + `onClick`. The widget
 *      renders into `mount`, reads expand state from `isExpanded()`
 *      (so the parent drawer's open/closed state drives the visual),
 *      and clicks invoke `onClick()` (so the parent drawer can
 *      toggle itself). */
export function init(opts?: {
  mount?: HTMLElement;
  isExpanded?: () => boolean;
  onClick?: () => void;
}) {
  if (rootEl) return;
  rootEl = document.createElement('div');
  rootEl.className = 'ambient-widget';
  if (opts?.mount) rootEl.classList.add('ambient-in-drawer');
  isExpandedRef = opts?.isExpanded || null;
  onClickRef = opts?.onClick || null;
  rootEl.addEventListener('click', () => {
    // In the open drawer the clock is only a readout; closing the drawer
    // is the X button's job.
    if (isExpandedRef && isExpanded()) return;
    // Compact (rail) state: click toggles the parent drawer.
    if (onClickRef) {
      onClickRef();
    } else {
      localExpanded = !localExpanded;
      try { localStorage.setItem(AMBIENT_PREF_KEY, localExpanded ? '1' : '0'); } catch {}
    }
    render();
  });
  (opts?.mount || document.body).appendChild(rootEl);
  render();
  tickTimer = setInterval(render, 60_000);
  // In-drawer mode reads `isExpanded()` from the parent drawer's
  // body class (e.g. `pin-drawer-open`). When the user toggles the
  // drawer the body class flips immediately but the widget's render
  // doesn't refire until the next 1-minute tick. Watch the body's class
  // attribute and re-render when the expanded state actually changed.
  if (opts?.mount && typeof MutationObserver !== 'undefined') {
    const bodyObserver = new MutationObserver(() => {
      if (rootEl && rootEl.classList.contains('expanded') !== isExpanded()) render();
    });
    bodyObserver.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  }
}

/** Re-render on demand — used by the parent drawer when its open/close
 *  state changes so the widget can switch between compact + expanded
 *  layouts without waiting for the 1-minute tick. */
export function repaint(): void {
  render();
}

function render() {
  if (!rootEl) return;
  const exp = isExpanded();
  rootEl.classList.toggle('expanded', exp);
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  rootEl.innerHTML = exp ? renderExpanded(hh, mm, now) : renderCompact(hh, mm, now);
}

function renderCompact(hh: string, mm: string, now: Date): string {
  const tz = tzAbbrev(now);
  const tzHtml = tz ? `<span class="ambient-tz">${escapeHtml(tz)}</span>` : '';
  return `<span class="ambient-time">${hh}:${mm}</span>${tzHtml}`;
}

function renderExpanded(hh: string, mm: string, dateObj: Date): string {
  const dateStr = dateObj.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  return `
    <div class="amb-clock">${hh}:${mm}</div>
    <div class="amb-date">${escapeHtml(dateStr)}</div>
  `;
}

export function dispose() {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  if (rootEl) { rootEl.remove(); rootEl = null; }
}
