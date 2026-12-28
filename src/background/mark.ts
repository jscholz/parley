/**
 * @fileoverview The work mark: the brand's two voice-arcs
 * (assets/icon-16.svg) in three states — none (idle), solid with a quick
 * breath (a foreground turn), thin outline with a slow breath (background
 * work), plus a count. One glyph everywhere: drawer row, transcript live
 * line, Activity's Running group. Animation is CSS on the svg itself
 * (opacity/transform only, styles/app.css `.work-mark`); with reduced
 * motion it holds still and solid-vs-thin keeps the states apart.
 */
import type { MarkState } from './model.ts';

const ARCS = '<path d="M 26 12 A 16 16 0 0 0 10 32 A 16 16 0 0 0 26 52"/>'
  + '<path d="M 38 12 A 16 16 0 0 1 54 32 A 16 16 0 0 1 38 52"/>';

export function arcsSvg(): string {
  return `<svg class="work-mark-svg" viewBox="0 0 64 64" aria-hidden="true" focusable="false">${ARCS}</svg>`;
}

/** A standalone mark element (no count). */
export function createMark(kind: 'fg' | 'bg', quiet = false): HTMLElement {
  const el = document.createElement('span');
  el.className = 'work-mark';
  el.dataset.kind = kind;
  if (quiet) el.dataset.quiet = 'true';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = arcsSvg();
  return el;
}

/** Bring `slot` (a `.work-mark` span, or null) in line with `m`.
 *  Returns the element to keep (null when the mark should be gone). Only
 *  attributes and the count text change on an existing node, so the
 *  running CSS animation is never restarted by an update. */
export function applyMark(slot: HTMLElement | null, m: MarkState): HTMLElement | null {
  if (!m.kind) return null;
  const el = slot ?? document.createElement('span');
  if (!slot) {
    el.className = 'work-mark sess-state-mark';
    el.setAttribute('role', 'img');
    el.innerHTML = arcsSvg() + '<span class="work-mark-count"></span>';
  }
  if (el.dataset.kind !== m.kind) el.dataset.kind = m.kind;
  if ((el.dataset.quiet === 'true') !== m.quiet) {
    if (m.quiet) el.dataset.quiet = 'true'; else delete el.dataset.quiet;
  }
  const count = el.querySelector('.work-mark-count');
  const text = m.kind === 'bg' && m.count > 0 ? String(m.count) : '';
  if (count && count.textContent !== text) count.textContent = text;
  const label = m.kind === 'fg' ? 'working' : m.label;
  if (el.getAttribute('aria-label') !== label) el.setAttribute('aria-label', label);
  return el;
}
