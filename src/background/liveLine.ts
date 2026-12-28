/**
 * @fileoverview The transcript's background-work live line: one row in the
 * existing activity-row style, after the last transcript row —
 * "2 agents working · evidence hunt · 43 calls · 4 min" — that updates in
 * place and expands IN PLACE to one line per sub-agent. Reconciler-owned
 * (spec kind `bgWork`, key `turn:background`); this module only builds and
 * patches its DOM. The elapsed time is a `[data-bg-started]` span the
 * background store re-labels every 30 s, so no re-render ticks.
 */
import type { BackgroundWorkSpec } from '../transcript/types.ts';
import { childMeta, formatElapsed, liveLineText, earliestStart } from './model.ts';
import { arcsSvg } from './mark.ts';
import { backgroundUnits } from './store.ts';

/** Per-chat expand choice for this page load. Unset → the default:
 *  expanded on a wide screen, collapsed at phone width. */
const expandedByChat = new Map<string, boolean>();

function defaultExpanded(): boolean {
  try { return window.matchMedia('(min-width: 700px)').matches; } catch { return false; }
}

function isExpanded(chatId: string): boolean {
  return expandedByChat.get(chatId) ?? defaultExpanded();
}

export function createBackgroundLine(spec: BackgroundWorkSpec): HTMLElement {
  const row = document.createElement('div');
  row.className = 'bg-work';
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'Background work');
  const summary = document.createElement('button');
  summary.type = 'button';
  summary.className = 'bg-work-summary';
  summary.innerHTML = `<span class="work-mark" data-kind="bg" aria-hidden="true">${arcsSvg()}</span>`
    + '<span class="bg-work-label"><b class="bg-work-head"></b>'
    + '<span class="bg-work-what"></span><span class="bg-work-num"></span></span>'
    + '<span class="bg-work-chev" aria-hidden="true"></span>';
  const kids = document.createElement('div');
  kids.className = 'bg-work-kids';
  row.append(summary, kids);
  summary.addEventListener('click', () => {
    const chatId = row.dataset.chatId || '';
    expandedByChat.set(chatId, !isExpanded(chatId));
    applyExpanded(row);
  });
  updateBackgroundLine(row, spec);
  return row;
}

function applyExpanded(row: HTMLElement): void {
  const open = isExpanded(row.dataset.chatId || '');
  const summary = row.querySelector<HTMLElement>('.bg-work-summary');
  const kids = row.querySelector<HTMLElement>('.bg-work-kids');
  const chev = row.querySelector<HTMLElement>('.bg-work-chev');
  summary?.setAttribute('aria-expanded', String(open));
  if (kids) kids.hidden = !open;
  if (chev) chev.textContent = open ? '▾' : '▸';
}

function setText(el: Element | null, text: string): void {
  if (el && el.textContent !== text) el.textContent = text;
}

/** Patch the on-screen line for `chatId` from the store, in place (text
 *  nodes and attributes only) — the path every progress update takes. */
export function patchBackgroundLine(chatId: string): void {
  if (typeof document === 'undefined') return;
  for (const row of Array.from(document.querySelectorAll<HTMLElement>('#transcript .bg-work'))) {
    if (row.dataset.chatId === chatId) paint(row, chatId);
  }
}

export function updateBackgroundLine(row: HTMLElement, spec: BackgroundWorkSpec): void {
  row.dataset.chatId = spec.chatId;
  paint(row, spec.chatId);
}

function paint(row: HTMLElement, chatId: string): void {
  const units = backgroundUnits(chatId);
  if (!units.length) return;   // the transcript drops the row on its next pass
  const t = liveLineText(units);
  if (t.quiet) row.dataset.quiet = 'true'; else delete row.dataset.quiet;
  const mark = row.querySelector<HTMLElement>('.bg-work-summary .work-mark');
  if (mark) { if (t.quiet) mark.dataset.quiet = 'true'; else delete mark.dataset.quiet; }
  setText(row.querySelector('.bg-work-head'), t.head);
  setText(row.querySelector('.bg-work-what'), t.label ? ` · ${t.label}` : '');
  const num = row.querySelector<HTMLElement>('.bg-work-num');
  const started = earliestStart(units);
  if (num) {
    let calls = num.querySelector<HTMLElement>('.bg-work-calls');
    let time = num.querySelector<HTMLElement>('[data-bg-started]');
    if (!calls || !time) {
      num.innerHTML = '<span class="bg-work-calls"></span> · <span data-bg-started=""></span>';
      calls = num.querySelector<HTMLElement>('.bg-work-calls')!;
      time = num.querySelector<HTMLElement>('[data-bg-started]')!;
    }
    setText(calls, t.calls ? ` · ${t.calls}` : '');
    if (time.dataset.bgStarted !== String(started)) time.dataset.bgStarted = String(started);
    setText(time, formatElapsed(started, Date.now()));
    // " · " separator before the time only when there is a time.
    const sep = time.previousSibling;
    if (sep && sep.nodeType === 3) sep.textContent = started ? ' · ' : '';
  }
  // One line per sub-agent, keyed so updates patch in place.
  const kids = row.querySelector<HTMLElement>('.bg-work-kids');
  if (kids) {
    const want: Array<{ key: string; label: string; meta: string; quiet: boolean }> = [];
    for (const u of units) {
      u.children.forEach((c, i) => want.push({
        key: c.id || `${u.id}:${i}`, label: c.label, meta: childMeta(c, u.status), quiet: u.status === 'stalling',
      }));
    }
    const have = new Map<string, HTMLElement>();
    for (const el of Array.from(kids.children) as HTMLElement[]) if (el.dataset.kid) have.set(el.dataset.kid, el);
    want.forEach((w, i) => {
      let el = have.get(w.key);
      if (!el) {
        el = document.createElement('div');
        el.className = 'bg-work-kid';
        el.dataset.kid = w.key;
        el.innerHTML = '<div class="bg-work-kid-t"></div><div class="bg-work-kid-m"></div>';
      }
      have.delete(w.key);
      setText(el.querySelector('.bg-work-kid-t'), w.label);
      setText(el.querySelector('.bg-work-kid-m'), w.meta);
      if (w.quiet) el.dataset.quiet = 'true'; else delete el.dataset.quiet;
      if (kids.children[i] !== el) kids.insertBefore(el, kids.children[i] || null);
    });
    for (const el of have.values()) el.remove();
  }
  applyExpanded(row);
}
