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
 * Presence NEVER creates transcript state. A chat the transcript has not
 * loaded (e.g. boot restored its snapshot and is still fetching it) keeps
 * its foreground flag here (`listFg`, from the list's turn_active) and its
 * background in src/background/store.ts; the transcript reads both once —
 * and only once — its own state exists (setBackgroundProbe, the flag
 * mirror below). Creating an empty state would make the reconciler wipe
 * the restored snapshot and save the empty page over it.
 */
import * as transcriptStore from '../transcript/store.ts';
import { applyServerTurnState } from '../transcript/turnIndicator.ts';
import { subscribeBackground, backgroundUnits, allBackground, clearBackground } from './store.ts';
import { markFor, strongestKind, type MarkKind, type MarkState } from './model.ts';
import { applyMark } from './mark.ts';
import { patchBackgroundLine } from './liveLine.ts';

const fgByChat = new Map<string, boolean>();
/** Foreground from the list for chats WITHOUT transcript state. */
const listFg = new Set<string>();
let wired = false;

/** A foreground turn, as far as the mark is concerned: only a backend that
 *  brackets turns (turn_start/turn_end) can say so — inferred liveness
 *  (typing, deltas) never clears reliably, so it never drives the mark.
 *  The list refresh reconciles every chat's flag (reconcileTurnsFromList). */
function isForeground(chatId: string): boolean {
  if (!transcriptStore.hasTurnLifecycle()) return false;
  const st = transcriptStore.peekState(chatId);
  return st ? st.turnActive === true : listFg.has(chatId);
}

export function markForChat(chatId: string, now: number = Date.now()): MarkState {
  return markFor(isForeground(chatId), backgroundUnits(chatId, now), 0);
}

/** Bring one drawer row's state slot in line. Safe to call on a freshly
 *  built row (renderRow) or an existing one. */
export function decorateRow(li: HTMLElement, chatId: string): void {
  const meta = li.querySelector<HTMLElement>('.sess-meta');
  if (meta) decorateMeta(meta, chatId);
}

/** The state slot: the right-hand end of the row's single-line meta row.
 *  Not inside the 2-line-clamped title, so the mark can neither wrap the
 *  title onto another line (the row would jump) nor be clipped by it. */
export function decorateMeta(meta: HTMLElement, chatId: string): void {
  const existing = meta.querySelector<HTMLElement>(':scope > .sess-state-mark');
  const el = applyMark(existing, markForChat(chatId));
  if (!el) { existing?.remove(); return; }
  if (el !== existing) meta.appendChild(el);
}

function rowFor(chatId: string): HTMLElement | null {
  const list = document.getElementById('sessions-list');
  if (!list) return null;
  const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(chatId) : chatId.replace(/"/g, '\\"');
  return list.querySelector<HTMLElement>(`li[data-chat-id="${esc}"]`);
}

let brandKind: string | null = null;
function paintBrand(): void {
  const kinds: MarkKind[] = [];
  for (const [chat, fg] of fgByChat) if (fg && isForeground(chat)) kinds.push('fg');
  for (const chat of listFg) if (isForeground(chat)) kinds.push('fg');
  if (!kinds.length && allBackground().length) kinds.push('bg');
  const kind = strongestKind(kinds);
  // Background everywhere quiet (stalling): the brand mark dims and stills too.
  const quiet = kind === 'bg' && allBackground().every((c) => c.units.every((u) => u.status === 'stalling'));
  const state = kind ? `${kind}${quiet ? ':quiet' : ''}` : null;
  if (state === brandKind) return;
  brandKind = state;
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('.sb-brand-mark, .sb-toggle-mark'))) {
    if (kind) el.dataset.work = kind; else delete el.dataset.work;
    if (quiet) el.dataset.quiet = 'true'; else delete el.dataset.quiet;
  }
  const brand = document.querySelector<HTMLElement>('.sb-brand');
  if (brand) brand.title = kind === 'fg' ? 'The agent is working' : kind === 'bg' ? 'Background agents working' : '';
}

function repaint(chatIds: Iterable<string>): void {
  if (typeof document === 'undefined') return;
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
  transcriptStore.setBackgroundProbe((id) => backgroundUnits(id).length > 0);
  subscribeBackground((changed) => {
    for (const id of changed) {
      // Presence only reaches the transcript (a line appears / goes), and
      // only for a chat it has loaded (setBackground never creates state);
      // content is patched in place — no re-projection per update.
      transcriptStore.setBackground(id, backgroundUnits(id).length > 0);
      patchBackgroundLine(id);
    }
    repaint(changed);
    window.dispatchEvent(new CustomEvent('parley:background-changed', { detail: { chatIds: [...changed] } }));
  });
  // Store notifies fire on every streamed delta: compare, repaint on flips only.
  transcriptStore.subscribe((chatId) => {
    // A chat's transcript state can be rebuilt (session switch, resume:
    // clearAll); put the background flag back so the live line returns
    // without waiting for the work to change.
    const st = transcriptStore.peekState(chatId);
    // Loaded now: the transcript's own turn state is the authority.
    if (st && listFg.delete(chatId)) repaint([chatId]);
    if (st && !!st.background !== backgroundUnits(chatId).length > 0) {
      transcriptStore.setBackground(chatId, !st.background);
      return;   // setBackground notified; that pass does the rest
    }
    const fg = isForeground(chatId);
    if ((fgByChat.get(chatId) ?? false) === fg) return;
    if (fg) fgByChat.set(chatId, true); else fgByChat.delete(chatId);
    repaint([chatId]);
  });
}

/** The list's word on which chats have a turn running (`turn_active`) —
 *  the reconcile that clears a working mark whose turn_end was missed (off
 *  screen, reconnect, gateway restart).
 *
 *  - A chat the transcript has not loaded: only `listFg` changes (never a
 *    transcript state is created).
 *  - A loaded chat (the open one included): applied only when nothing
 *    touched its turn state since the fetch started — `seqAtFetch` is
 *    transcriptStore.liveTurnSeqSnapshot() taken before it, bumped by live
 *    brackets AND by every items-page turn_active — so a newer /messages
 *    or bracket always wins.
 *  - `complete` (the response holds every chat, i.e. fewer rows than the
 *    page limit): a chat it no longer lists (deleted while we were away)
 *    loses its foreground mark and background work. On a full page, a
 *    missing chat may just be older than the page: left alone; opening it
 *    re-reads its turn state from its own page. */
export function reconcileTurnsFromList(
  rows: ReadonlyArray<{ chat_id: string; turn_active?: unknown }>,
  seqAtFetch: ReadonlyMap<string, number>,
  opts: { complete?: boolean } = {},
): void {
  const touched: string[] = [];
  const unchanged = (id: string) => transcriptStore.turnStateSeq(id) === (seqAtFetch.get(id) ?? 0);
  for (const row of rows) {
    if (!row || typeof row.turn_active !== 'boolean') continue;
    const id = row.chat_id;
    const s = transcriptStore.peekState(id);
    if (!s) {
      const had = listFg.has(id);
      if (row.turn_active) listFg.add(id); else listFg.delete(id);
      if (had !== row.turn_active) touched.push(id);
      continue;
    }
    if (!transcriptStore.hasTurnLifecycle() || !unchanged(id)) continue;
    if (row.turn_active === false && s.turnActive === true) applyServerTurnState(id, false);
    else if (row.turn_active === true && s.turnActive !== true) transcriptStore.setTurnActive(id, true);
  }
  if (opts.complete) {
    const listed = new Set(rows.map((r) => r?.chat_id));
    for (const id of [...listFg]) if (!listed.has(id)) { listFg.delete(id); touched.push(id); }
    for (const id of [...fgByChat.keys()]) {
      if (listed.has(id) || !unchanged(id)) continue;
      if (transcriptStore.peekState(id)?.turnActive === true) applyServerTurnState(id, false);
    }
    for (const { chatId } of allBackground()) if (!listed.has(chatId)) clearBackground(chatId);
  }
  if (touched.length) repaint(touched);
}

/** A deleted chat: drop every mark presence holds for it. */
export function forgetChat(chatId: string): void {
  listFg.delete(chatId);
  fgByChat.delete(chatId);
  repaint([chatId]);
}
