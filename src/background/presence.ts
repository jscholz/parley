/**
 * @fileoverview Where the work mark shows: the drawer row's state slot
 * (before the unread chip) and the brand mark in the sidebar header (the
 * agent as a whole — the strongest state across chats).
 *
 * Two inputs, one precedence (model.markFor): a foreground turn (the
 * transcript store's lifecycle-driven `turnActive`, i.e. turn_start →
 * turn_end) beats background work (src/background/store.ts), which shows
 * a count. Rows are never reordered here — only their slot changes.
 *
 * Also mirrors each chat's units into the transcript store so the
 * projection can place the live line.
 */
import * as transcriptStore from '../transcript/store.ts';
import { subscribeBackground, backgroundUnits, allBackground } from './store.ts';
import { markFor, strongestKind, type MarkKind, type MarkState } from './model.ts';
import { applyMark } from './mark.ts';

const fgByChat = new Map<string, boolean>();
let wired = false;

function isForeground(chatId: string): boolean {
  return transcriptStore.peekState(chatId)?.turnActive === true;
}

export function markForChat(chatId: string, now: number = Date.now()): MarkState {
  return markFor(isForeground(chatId), backgroundUnits(chatId, now), 0);
}

/** Bring one drawer row's state slot in line. Safe to call on a freshly
 *  built row (renderRow) or an existing one. */
export function decorateRow(li: HTMLElement, chatId: string): void {
  const snippet = li.querySelector<HTMLElement>('.sess-snippet');
  if (snippet) decorateSnippet(snippet, chatId);
}

/** The same, given the row's `.sess-snippet` (the state slot's home). */
export function decorateSnippet(snippet: HTMLElement, chatId: string): void {
  const existing = snippet.querySelector<HTMLElement>('.sess-state-mark');
  const el = applyMark(existing, markForChat(chatId));
  if (!el) { existing?.remove(); return; }
  if (el === existing) return;
  // Mark first, then the unread chip (they can show together).
  snippet.insertBefore(el, snippet.querySelector('.sess-unread-chip'));
}

function rowFor(chatId: string): HTMLElement | null {
  const list = document.getElementById('sessions-list');
  if (!list) return null;
  const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(chatId) : chatId.replace(/"/g, '\\"');
  return list.querySelector<HTMLElement>(`li[data-chat-id="${esc}"]`);
}

let brandKind: MarkKind = null;
function paintBrand(): void {
  const kinds: MarkKind[] = [];
  for (const [chat, fg] of fgByChat) if (fg && isForeground(chat)) kinds.push('fg');
  if (!kinds.length && allBackground().length) kinds.push('bg');
  const kind = strongestKind(kinds);
  if (kind === brandKind) return;
  brandKind = kind;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('.sb-brand-mark, .sb-toggle-mark'))) {
    if (kind) el.dataset.work = kind; else delete el.dataset.work;
  }
  const brand = document.querySelector<HTMLElement>('.sb-brand');
  if (brand) brand.title = kind === 'fg' ? 'The agent is working' : kind === 'bg' ? 'Background agents working' : '';
}

function repaint(chatIds: Iterable<string>): void {
  for (const id of chatIds) {
    const li = rowFor(id);
    if (li) decorateRow(li, id);
  }
  paintBrand();
}

/** Start listening (once, from main). */
export function initBackgroundPresence(): void {
  if (wired) return;
  wired = true;
  subscribeBackground((changed) => {
    for (const id of changed) transcriptStore.setBackground(id, backgroundUnits(id));
    repaint(changed);
    window.dispatchEvent(new CustomEvent('parley:background-changed', { detail: { chatIds: [...changed] } }));
  });
  // Store notifies fire on every streamed delta: compare, repaint on flips only.
  transcriptStore.subscribe((chatId) => {
    const fg = isForeground(chatId);
    if ((fgByChat.get(chatId) ?? false) === fg) return;
    if (fg) fgByChat.set(chatId, true); else fgByChat.delete(chatId);
    repaint([chatId]);
  });
}
