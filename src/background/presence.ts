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
 * Presence NEVER creates transcript state (an empty one would make the
 * reconciler wipe a boot-restored snapshot and save the empty page over it).
 *
 * Foreground, as a pure read: a chat whose transcript has its own turn state
 * (a turn bracket or a page's turn_active set `turnActive` to a boolean)
 * shows that; any other chat shows the list's word (`listFg`), which lapses
 * LIST_FG_TTL_MS after the last list row that still said active. Nothing is
 * copied between the two and creating a chat state changes nothing.
 * Marks clear only on positive evidence — never because a chat is absent
 * from a list response (a soft-failed or not-yet-updated list says nothing).
 */
import * as transcriptStore from '../transcript/store.ts';
import { applyServerTurnState } from '../transcript/turnIndicator.ts';
import { subscribeBackground, backgroundUnits, allBackground } from './store.ts';
import { markFor, strongestKind, type MarkKind, type MarkState } from './model.ts';
import { applyMark } from './mark.ts';
import { patchBackgroundLine } from './liveLine.ts';

const fgByChat = new Map<string, boolean>();
/** Foreground from the list for chats whose transcript has no turn state of
 *  its own: chat → local ms it lapses. */
const listFg = new Map<string, number>();
/** ~3 list refreshes (5 s each) plus margin. Covers a chat deleted while we
 *  were away and one that fell off the list's page. */
export const LIST_FG_TTL_MS = 16_000;
let listFgTimer: ReturnType<typeof setInterval> | null = null;
let wired = false;

/** A foreground turn, as far as the mark is concerned: only a backend that
 *  brackets turns (turn_start/turn_end) can say so — inferred liveness
 *  (typing, deltas) never clears reliably, so it never drives the mark.
 *  The list refresh reconciles every chat's flag (reconcileTurnsFromList). */
function ownTurnState(chatId: string): boolean | null {
  const t = transcriptStore.peekState(chatId)?.turnActive;
  return typeof t === 'boolean' ? t : null;
}

function isForeground(chatId: string, now: number = Date.now()): boolean {
  if (!transcriptStore.hasTurnLifecycle()) return false;
  const own = ownTurnState(chatId);
  return own !== null ? own : (listFg.get(chatId) ?? 0) > now;
}

export function markForChat(chatId: string, now: number = Date.now()): MarkState {
  return markFor(isForeground(chatId, now), backgroundUnits(chatId, now), 0);
}

/** Retire lapsed list flags and repaint the chats they belonged to. */
function sweepListFg(now: number = Date.now()): void {
  const gone: string[] = [];
  for (const [id, until] of listFg) if (until <= now) { listFg.delete(id); gone.push(id); }
  if (!listFg.size && listFgTimer) { clearInterval(listFgTimer); listFgTimer = null; }
  if (gone.length) repaint(gone);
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
  for (const chat of listFg.keys()) if (isForeground(chat)) kinds.push('fg');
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
    if (st && !!st.background !== backgroundUnits(chatId).length > 0) {
      transcriptStore.setBackground(chatId, !st.background);
      return;   // setBackground notified; that pass does the rest
    }
    const fg = isForeground(chatId);
    if ((fgByChat.get(chatId) ?? false) === fg) return;
    if (fg) fgByChat.set(chatId, true); else fgByChat.delete(chatId);
    repaint([chatId]);
  });
  // Anything applied before we listened (a list read during boot) is not
  // "a change" any more — paint it now so it is not missed for good.
  const early = allBackground().map((c) => c.chatId);
  for (const id of early) transcriptStore.setBackground(id, true);
  repaint(early);
}

/** The list's word on which chats have a turn running (`turn_active`) —
 *  how a working mark whose turn_end was missed gets cleared. Only the
 *  chats the response LISTS are touched; absence means nothing.
 *
 *  - A chat whose transcript has its own turn state: applied only when
 *    nothing touched that state since the fetch started (`seqAtFetch`,
 *    transcriptStore.liveTurnSeqSnapshot() before it; bumped by brackets
 *    and every page's turn_active), so a newer /messages or bracket wins.
 *  - Any other chat: its list flag is set (and its ttl renewed) or dropped.
 *  Never creates transcript state. */
export function reconcileTurnsFromList(
  rows: ReadonlyArray<{ chat_id: string; turn_active?: unknown }>,
  seqAtFetch: ReadonlyMap<string, number>,
  opts: { now?: number } = {},
): void {
  const now = opts.now ?? Date.now();
  const touched: string[] = [];
  for (const row of rows) {
    if (!row || typeof row.turn_active !== 'boolean') continue;
    const id = row.chat_id;
    const before = isForeground(id, now);
    if (row.turn_active) listFg.set(id, now + LIST_FG_TTL_MS); else listFg.delete(id);
    const own = ownTurnState(id);
    if (own !== null && transcriptStore.hasTurnLifecycle()
        && transcriptStore.turnStateSeq(id) === (seqAtFetch.get(id) ?? 0)) {
      if (row.turn_active === false && own) applyServerTurnState(id, false);
      else if (row.turn_active === true && !own) transcriptStore.setTurnActive(id, true);
    }
    if (isForeground(id, now) !== before) touched.push(id);
  }
  if (listFg.size && !listFgTimer && typeof setInterval === 'function') {
    listFgTimer = setInterval(() => sweepListFg(), 5_000);
    (listFgTimer as any)?.unref?.();
  }
  if (touched.length) repaint(touched);
}

/** A deleted chat: drop every mark presence holds for it. */
export function forgetChat(chatId: string): void {
  listFg.delete(chatId);
  fgByChat.delete(chatId);
  repaint([chatId]);
}
