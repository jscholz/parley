/**
 * @fileoverview Crack A — per-chat ChatState store. The single source of
 * truth that the projection consumes.
 *
 * Wiring:
 *   - `/v1/conversations/{id}/items` responses call `setDurable` +
 *     `mergeTurnSnapshot` for the active chat.
 *   - SSE handlers call `appendInflight` as each envelope arrives.
 *   - Optimistic send path calls `addPendingSend` before posting;
 *     `markPendingSendFailed` on POST error; `clearPendingSend` on
 *     reply_final acknowledgement.
 *
 * Subscribers are notified per-chat. The reconciler subscribes and
 * re-projects + re-renders only when the *active* chat changes — events
 * for background chats mutate state silently so a future switch-back
 * sees the up-to-date model.
 */

import { advanceSpeech, provisional, hasSpokenText } from './liveCall.ts';
import type {
  ArtifactRef,
  ChatState,
  ConversationItem,
  Decoration,
  PendingSend,
  ParleyEnvelope,
  TurnAck,
} from './types.ts';

const states = new Map<string, ChatState>();
// SSE lines placed directly in durable still need to survive a stale
// cache/server tail until history supplies its own row with that parley_id.
// Track only the local objects so a confirmed row can later be deleted.
const unconfirmedLines = new WeakSet<ConversationItem>();
const subscribers = new Set<(chatId: string) => void>();

function emptyChatState(): ChatState {
  return {
    durable: [],
    inflight: [],
    pendingSends: [],
    pagination: { firstId: null, hasMore: false, lastId: null, hasMoreNewer: false },
    decorations: [],
    turnStatus: null,
    turnActive: null,
    ...(lifecycleBackend ? { turnLifecycle: true } : {}),
  };
}

/** Pagination as the items endpoint surfaces it. Callers may pass only
 *  the older-cursor half (`firstId`/`hasMore`) — the newer-cursor half
 *  defaults to "tail-anchored" (lastId null, hasMoreNewer false), which
 *  is correct for a normal resume / load-earlier where the loaded run
 *  already reaches the live tail. Only a deep `around` window passes the
 *  newer half explicitly. */
type PaginationInput = {
  firstId: number | null;
  hasMore: boolean;
  lastId?: number | null;
  hasMoreNewer?: boolean;
};

/** Non-creating read. Returns null when no state exists for `chatId` —
 *  callers that must distinguish "hydrated (possibly empty)" from
 *  "never loaded this page-load" use this instead of getState, whose
 *  lazy-create makes absence unobservable. Example: the new-chat no-op
 *  guard on a cold offline resume (boot fetch failed, only the DOM
 *  snapshot is on screen) must not read a never-hydrated chat as
 *  "empty" and swallow the click. */
export function peekState(chatId: string): ChatState | null {
  return states.get(chatId) ?? null;
}

/** Get (and lazily create) the ChatState for `chatId`. Returns a live
 *  reference — callers should NOT mutate it directly; go through the
 *  exported mutators so subscribers fire. */
export function getState(chatId: string): ChatState {
  let s = states.get(chatId);
  if (!s) {
    s = emptyChatState();
    // Background work already running for the chat is part of its state
    // from the first render (no second render to add the live line).
    if (backgroundProbe?.(chatId)) s.background = { chatId };
    states.set(chatId, s);
  }
  return s;
}

/** Background presence registers how to ask "is work running here?"
 *  (src/background/presence.ts). It NEVER creates state itself. */
let backgroundProbe: ((chatId: string) => boolean) | null = null;
export function setBackgroundProbe(fn: ((chatId: string) => boolean) | null): void { backgroundProbe = fn; }

/** Replace durable rows wholesale (typical /messages response). Also
 *  drops inflight envelopes that belong to turns we've already seen
 *  reply_final for — durable is now authoritative for that turn, and
 *  the local envelopes were only useful for the streaming window.
 *
 *  Why: when the plugin's `_write_msg_links_after_turn` fails to link a
 *  state.db row to its SSE-shape parley_id, the projection sees two
 *  keys for the same message — durable's integer-id key and inflight's
 *  umsg_ / msg_ key — and can't dedup them. Result: an "orphan tail"
 *  of duplicate ghost turns at the bottom of the transcript with
 *  synthetic timestamps (entire turns re-appearing at the bottom of
 *  the transcript).
 *
 *  Dropping completed-turn envelopes here breaks the accumulation: the
 *  in-progress turn (no reply_final yet) is preserved for live render. */
export function setDurable(
  chatId: string,
  items: ConversationItem[],
  pagination: PaginationInput,
): void {
  const s = getState(chatId);
  s.durable = items.slice();
  if (s.speech?.length) for (const row of items) confirmSpeech(s, row);
  s.pagination = {
    firstId: pagination.firstId,
    hasMore: pagination.hasMore,
    lastId: pagination.lastId ?? null,
    hasMoreNewer: pagination.hasMoreNewer ?? false,
  };
  s.inflight = dropCompletedTurnEnvelopes(s.inflight, s.durable);
  notify(chatId);
}

/** Set / clear the start of the chat's unread run (the "New" divider). */
export function setUnreadFrom(chatId: string, ms: number | null): void {
  const s = ms == null ? peekState(chatId) : getState(chatId);
  if (!s) return;
  const next = typeof ms === 'number' && ms > 0 ? ms : null;
  if ((s.unreadFrom ?? null) === next) return;
  s.unreadFrom = next;
  notify(chatId);
}

/** Replace fields on ONE durable row in place (tool-output lazy load,
 *  2026-10-12: the page carried a preview; the full content arrived).
 *  Returns false when no row has that id. Notifies on change. */
export function patchDurableRow(
  chatId: string,
  rowId: string | number,
  patch: Partial<ConversationItem>,
): boolean {
  const s = peekState(chatId);
  if (!s) return false;
  const key = String(rowId);
  const idx = s.durable.findIndex((d) => String(d.id) === key);
  if (idx < 0) return false;
  s.durable[idx] = { ...s.durable[idx], ...patch };
  notify(chatId);
  return true;
}

/** Walk an envelope array and drop completed-turn envelopes whose
 *  reply_final's message_id is present in durable as a `parley_id`.
 *  "Completed" = reply_final has fired; "present in durable" = the
 *  server-side mirror caught up and the projection can dedup off
 *  durable. When the mirror hasn't caught up (e.g. background-chat
 *  reply arrived via SSE but state.db/parley.db write-through
 *  hasn't landed yet), the inflight envelope is the ONLY copy of
 *  the content and we must NOT drop it (e.g.
 *  background-reply-first-switch-shows-content.mjs).
 *
 *  Original motivation (commit 4d2f7dd): plugin's link-table write
 *  silently failed → durable had assistant rows with parley_id
 *  NULL → projection couldn't dedup integer-id durable keys against
 *  SSE-shape inflight keys → ghost-tail of the just-finished turn.
 *  With phase-3 self-heal landed in supplemental store, the NULL
 *  parley_id case is rare; when it still occurs the inflight
 *  envelope stays and the projection's own dedup (text match by
 *  key) handles it.
 */
function dropCompletedTurnEnvelopes(
  envs: ParleyEnvelope[],
  durable: ConversationItem[],
): ParleyEnvelope[] {
  if (envs.length === 0) return envs;
  const durableParleyIds = new Set<string>();
  for (const d of durable) {
    if (d.parley_id) durableParleyIds.add(d.parley_id);
  }
  // A live artifact card (or a live call's line) the durable page now
  // carries: durable owns it.
  if (envs.some((e) => isConfirmedLiveEnvelope(e, durableParleyIds))) {
    envs = envs.filter((e) => !isConfirmedLiveEnvelope(e, durableParleyIds));
    if (envs.length === 0) return envs;
  }
  // Walk from end; find the most recent reply_final whose message_id
  // IS present in durable. Only completed turns whose mirror has
  // landed are safe to drop. Everything earlier (and everything since)
  // stays — the inflight is still the source of truth for those.
  let lastSafeIdx = -1;
  for (let i = envs.length - 1; i >= 0; i--) {
    const e = envs[i];
    if (e.type !== 'reply_final') continue;
    const mid = (e as { message_id?: string }).message_id;
    if (mid && durableParleyIds.has(mid)) {
      lastSafeIdx = i;
      break;
    }
  }
  if (lastSafeIdx < 0) return envs;
  // Speech is independent of the agent turn. Its history write can lag
  // behind the reply; only a matching durable line above retires it.
  return envs.filter((e, i) => i > lastSafeIdx || isLiveRowsEnvelope(e));
}

/** Reconcile a freshly-fetched TAIL page into the buffer WITHOUT discarding
 *  loaded-earlier history. The post-reply durable refresh
 *  (schedulePostFinalDurableRefresh) and the disconnect reconcile both
 *  refetch only the newest page; a wholesale setDurable(tailPage) would
 *  throw away the pages the user scrolled up to load (Regression:
 *  "scrolled up to find something, the reply landed, the loaded history was
 *  gone"). When the buffer holds rows OLDER than this tail page, keep that
 *  head and splice the authoritative tail onto it; otherwise behave exactly
 *  like setDurable. A gap-bearing buffer (a non-tail-anchored drill window)
 *  replaces — a plain tail refresh can't reason across the gap. */
export function mergeTailRefresh(
  chatId: string,
  tailItems: ConversationItem[],
  tailPagination: PaginationInput,
): void {
  const s = getState(chatId);
  // Compute the older head from the page boundaries before restoring
  // any SSE lines. A local timestamp must not change the paging cursor.
  const replace = !tailItems.length || s.durable.some(it => it.role === 'gap');
  const tailMinTs = minNormTs(tailItems);
  const tailIds = itemIdSet(tailItems);
  const head: ConversationItem[] = [];
  const missing: ConversationItem[] = [];
  for (const it of s.durable) {
    if (!replace && normTs(it) < tailMinTs && !isDup(it, tailIds)) {
      head.push(it);
    } else if (unconfirmedLines.has(it) && it.parley_id && !tailIds.has(it.parley_id)) {
      // A cache paint or an earlier request can predate live_rows.
      // Keep the line in this render so keyed reconciliation never
      // removes it or moves the following hand-over into its place.
      missing.push(it);
    }
  }
  if (missing.length) {
    tailItems = [...tailItems, ...missing].sort((a, b) => normTs(a) - normTs(b));
  }
  if (head.length === 0) {
    // No loaded-earlier history to protect — identical to a plain replace.
    setDurable(chatId, tailItems, tailPagination);
    return;
  }
  s.durable = head.concat(tailItems);
  if (s.speech?.length) for (const row of tailItems) confirmSpeech(s, row);
  // Older cursor stays the buffer's (the head is preserved); newer cursor
  // comes from the tail page (it reaches the live tail).
  s.pagination = {
    firstId: s.pagination.firstId,
    hasMore: s.pagination.hasMore,
    lastId: tailPagination.lastId ?? null,
    hasMoreNewer: tailPagination.hasMoreNewer ?? false,
  };
  s.inflight = dropCompletedTurnEnvelopes(s.inflight, s.durable);
  notify(chatId);
}

/** Prepend older rows from a load-earlier fetch. Only the older-cursor
 *  half (`firstId`/`hasMore`) moves; the newer cursor (lastId/
 *  hasMoreNewer) is untouched — prepending head rows can't change where
 *  the tail of the loaded run sits. */
export function prependDurable(
  chatId: string,
  items: ConversationItem[],
  pagination: { firstId: number | null; hasMore: boolean },
): void {
  const s = getState(chatId);
  // Dedup against the existing buffer — a load-earlier page that overlaps
  // the head (re-fetch, retry, racing merge) must not stack duplicate rows.
  const existingIds = itemIdSet(s.durable);
  const fresh = items.filter(it => !isDup(it, existingIds));
  if (fresh.length) s.durable = fresh.concat(s.durable);
  s.pagination = { ...s.pagination, firstId: pagination.firstId, hasMore: pagination.hasMore };
  pruneConfirmedArtifactShows(s);
  notify(chatId);
}

/** Append newer rows from a load-later fetch — the symmetric counterpart
 *  to prependDurable. Only the newer-cursor half (`lastId`/
 *  `hasMoreNewer`) moves; the older cursor is untouched. When
 *  `hasMoreNewer` becomes false the loaded run has reached the live tail,
 *  which is the signal the caller uses to (re)enable IDB persistence for
 *  the now-contiguous-to-tail transcript. */
export function appendDurable(
  chatId: string,
  items: ConversationItem[],
  pagination: { lastId: number | null; hasMoreNewer: boolean },
): void {
  const s = getState(chatId);
  // Dedup against the existing buffer — symmetric to prependDurable.
  const existingIds = itemIdSet(s.durable);
  const fresh = items.filter(it => !isDup(it, existingIds));
  if (fresh.length) s.durable = s.durable.concat(fresh);
  s.pagination = { ...s.pagination, lastId: pagination.lastId, hasMoreNewer: pagination.hasMoreNewer };
  pruneConfirmedArtifactShows(s);
  notify(chatId);
}

// ── Gap-aware window splice (issue #227 / #1 missing-bubble) ─────────────
//
// A deep-pin / search drill used to REPLACE the buffer with a floating
// ~40-row `around` window (setDurable, hasMoreNewer=true). That made the
// pin and the live tail MUTUALLY EXCLUSIVE: jumping back to the bottom
// re-fetched, and a non-overlapping merge could splice a SILENT hole
// (the #223 / missing-user-bubble class). spliceWindow instead inserts
// the window ALONGSIDE the existing tail with an explicit `role:'gap'`
// marker at the discontinuity, so:
//   - the tail stays in the buffer (scroll-to-bottom is instant), and
//   - the missing range is VISIBLE as a tappable "…" the user can load.

export type SpliceResult = 'replaced' | 'merged' | 'spliced' | 'noop';

/** Splice a drill `around` window into the buffer next to the existing
 *  run, marking any discontinuity with a gap row. See block comment above.
 *
 *  - Empty buffer → straight replace (floating window).
 *  - Window already fully present → no-op (idempotent: the cache-paint and
 *    server-reconcile passes of one drill both call this with the same
 *    window; the second must not double-splice or revert the splice).
 *  - Buffer already carries a gap (a PRIOR spliced window) → replace; v1
 *    supports ONE window spliced alongside the tail.
 *  - Window overlaps the existing run → contiguous merge (no gap).
 *  - Window disjoint → splice with a gap marker between the two runs. The
 *    older cursor moves to the window's; the tail cursor (lastId/
 *    hasMoreNewer) is KEPT, so the buffer still reaches wherever it did. */
export function spliceWindow(
  chatId: string,
  windowItems: ConversationItem[],
  windowPagination: PaginationInput,
): SpliceResult {
  const s = getState(chatId);
  const realWindow = windowItems.filter(it => it.role !== 'gap');
  if (!realWindow.length) return 'noop';

  if (s.durable.length === 0) {
    s.durable = realWindow.slice();
    s.pagination = fullPagination(windowPagination);
    s.inflight = dropCompletedTurnEnvelopes(s.inflight, s.durable);
    notify(chatId);
    return 'replaced';
  }

  const existingIds = itemIdSet(s.durable);
  if (realWindow.every(it => isDup(it, existingIds))) return 'noop';

  if (s.durable.some(it => it.role === 'gap')) {
    s.durable = realWindow.slice();
    s.pagination = fullPagination(windowPagination);
    s.inflight = dropCompletedTurnEnvelopes(s.inflight, s.durable);
    notify(chatId);
    return 'replaced';
  }

  const fresh = realWindow.filter(it => !isDup(it, existingIds));
  const overlaps = fresh.length < realWindow.length;
  const windowIsOlder = minNormTs(realWindow) <= minNormTs(s.durable);

  if (overlaps) {
    if (windowIsOlder) {
      s.durable = fresh.concat(s.durable);
      s.pagination = { ...s.pagination, firstId: windowPagination.firstId, hasMore: !!windowPagination.hasMore };
    } else {
      s.durable = s.durable.concat(fresh);
      s.pagination = {
        ...s.pagination,
        lastId: windowPagination.lastId ?? s.pagination.lastId,
        hasMoreNewer: !!windowPagination.hasMoreNewer,
      };
    }
    pruneConfirmedArtifactShows(s);
    notify(chatId);
    return 'merged';
  }

  // Disjoint: insert a gap marker between the two runs.
  if (windowIsOlder) {
    const olderBoundary = pickByNormTs(fresh, 'max');         // window's newest row
    const newerBoundary = pickByNormTs(s.durable, 'min');     // existing's oldest row
    s.durable = fresh.concat([makeGap(olderBoundary, newerBoundary)], s.durable);
    s.pagination = { ...s.pagination, firstId: windowPagination.firstId, hasMore: !!windowPagination.hasMore };
  } else {
    const olderBoundary = pickByNormTs(s.durable, 'max');     // existing's newest row
    const newerBoundary = pickByNormTs(fresh, 'min');         // window's oldest row
    s.durable = s.durable.concat([makeGap(olderBoundary, newerBoundary)], fresh);
    s.pagination = {
      ...s.pagination,
      lastId: windowPagination.lastId ?? s.pagination.lastId,
      hasMoreNewer: !!windowPagination.hasMoreNewer,
    };
  }
  pruneConfirmedArtifactShows(s);
  notify(chatId);
  return 'spliced';
}

/** Shrink — and eventually close — a gap by inserting freshly-fetched rows
 *  at its OLDER edge. `gapAfterId` identifies the gap (its fill cursor).
 *  `rows` is the loadLater(gapAfterId) result; `reachedTail` is true when
 *  the server can no longer page newer. The gap closes once the new rows
 *  connect to the newer-side run (overlap), the fetch is exhausted, or the
 *  server reports no more newer rows; otherwise the gap's cursor advances. */
export function fillGap(
  chatId: string,
  gapAfterId: number,
  rows: ConversationItem[],
  reachedTail: boolean,
): void {
  const s = getState(chatId);
  const gi = s.durable.findIndex(
    it => it.role === 'gap' && Number(it.gap_after_id) === Number(gapAfterId),
  );
  if (gi < 0) return;
  const gap = s.durable[gi];
  const before = s.durable.slice(0, gi);
  const after = s.durable.slice(gi + 1);
  const existingIds = itemIdSet(before.concat(after));
  const incoming = (rows || []).filter(it => it.role !== 'gap');
  const fresh = incoming.filter(it => !isDup(it, existingIds));
  const afterIds = itemIdSet(after);
  const connected = incoming.some(it => isDup(it, afterIds)) || reachedTail || incoming.length === 0;
  if (connected) {
    s.durable = before.concat(fresh, after);
  } else {
    const lastFetched = fresh[fresh.length - 1];
    if (lastFetched) {
      gap.gap_older_id = String(lastFetched.parley_id || lastFetched.id);
      gap.gap_after_id = Number(lastFetched.id);
      gap.id = `gapmark_${gap.gap_older_id}_${gap.gap_newer_id ?? ''}`;
    }
    s.durable = before.concat(fresh, [gap], after);
  }
  notify(chatId);
}

function fullPagination(p: PaginationInput): ChatState['pagination'] {
  return {
    firstId: p.firstId,
    hasMore: p.hasMore,
    lastId: p.lastId ?? null,
    hasMoreNewer: p.hasMoreNewer ?? false,
  };
}

function makeGap(olderRow: ConversationItem, newerRow: ConversationItem): ConversationItem {
  const olderId = String(olderRow.parley_id || olderRow.id);
  const newerId = String(newerRow.parley_id || newerRow.id);
  const mid = (normTs(olderRow) + normTs(newerRow)) / 2;
  return {
    id: `gapmark_${olderId}_${newerId}`,
    role: 'gap',
    content: '',
    timestamp: denormTs(mid),
    gap_older_id: olderId,
    gap_newer_id: newerId,
    gap_after_id: Number(olderRow.id),
  };
}

function itemIdSet(items: ConversationItem[]): Set<string> {
  const set = new Set<string>();
  for (const it of items) {
    set.add(String(it.id));
    if (it.parley_id) set.add(it.parley_id);
  }
  return set;
}

function isDup(it: ConversationItem, ids: Set<string>): boolean {
  if (ids.has(String(it.id))) return true;
  if (it.parley_id && ids.has(it.parley_id)) return true;
  return false;
}

/** Mirror of projection.ts normalizeTimestamp — seconds (<1e12) → ms. */
function normTs(it: ConversationItem): number {
  const raw = it.timestamp ?? it.created_at;
  if (raw == null) return 0;
  return raw < 1e12 ? raw * 1000 : raw;
}

/** Inverse of normTs: pick a raw value that normalizes back to `ms`, so a
 *  synthetic gap timestamp sorts between its two neighbours regardless of
 *  whether they're stored in seconds or ms. */
function denormTs(ms: number): number {
  return ms >= 1e12 ? ms : ms / 1000;
}

function minNormTs(items: ConversationItem[]): number {
  let min = Infinity;
  for (const it of items) { const t = normTs(it); if (t < min) min = t; }
  return min === Infinity ? 0 : min;
}

function pickByNormTs(items: ConversationItem[], which: 'min' | 'max'): ConversationItem {
  let best = items[0];
  let bestTs = normTs(best);
  for (const it of items) {
    const t = normTs(it);
    if (which === 'max' ? t > bestTs : t < bestTs) { best = it; bestTs = t; }
  }
  return best;
}

/** Missing and empty buffers carry no completion signal. Only durable
 * confirmation or clearInflightThroughReplyFinal retires a live final. */
export function mergeTurnSnapshot(chatId: string, envelopes?: ParleyEnvelope[]): void {
  if (!Array.isArray(envelopes) || !envelopes.length) return;
  const s = getState(chatId);
  // The snapshot is the agent's turn buffer; a live artifact card is
  // proxy-made and never in it. Keep the ones no durable page carries yet.
  const durableIds = new Set(s.durable.map((d) => d.parley_id).filter(Boolean)) as Set<string>;
  const incomingIds = new Set(envelopes.filter(isArtifactShow).map((e) => e.artifact_id));

  // TurnBuffer snapshots can omit origin. Preserve the SSE metadata and
  // the position of call lines that preceded this turn.
  const first = envelopes[0];
  const anchor = first.type === 'user_message'
    ? s.inflight.findIndex(e => e.type === 'user_message' && e.message_id === first.message_id)
    : -1;
  const snapshotFinals = new Set(envelopes.flatMap(e => e.type === 'reply_final' ? [e.message_id] : []));
  let lastFinal = -1;
  s.inflight.forEach((e, index) => {
    if (e.type === 'reply_final' && e.message_id && !durableIds.has(e.message_id)
        && !snapshotFinals.has(e.message_id)) lastFinal = index;
  });
  if (lastFinal >= 0) {
    // An older buffer must not reopen completed tools. A distinct next
    // user turn can advance while the previous reply awaits persistence.
    if (first.type !== 'user_message' || !first.message_id) return;
    if (anchor >= 0 && anchor <= lastFinal) return;
    // If the echo was missed, the old user ID may be unknown. A delta
    // for the completed reply still identifies a stale snapshot.
    if (anchor < 0 && envelopes.some(delta => delta.type === 'reply_delta' &&
        s.inflight.some(e => e.type === 'reply_final' && e.message_id === delta.message_id))) return;
  }
  const previous = s.inflight[anchor];
  if (first.type === 'user_message' && !first.origin && previous?.type === 'user_message' && previous.origin) {
    envelopes = [{ ...first, origin: previous.origin, live_ask: first.live_ask ?? previous.live_ask }, ...envelopes.slice(1)];
  }
  const before: ParleyEnvelope[] = [];
  const after: ParleyEnvelope[] = [];
  s.inflight.forEach((e, index) => {
    if (index <= lastFinal) before.push(e);
    else if ((isArtifactShow(e) && !durableIds.has(e.artifact_id) && !incomingIds.has(e.artifact_id))
        || (isLiveRowsEnvelope(e) && !isConfirmedLiveEnvelope(e, durableIds))) {
      (index < anchor ? before : after).push(e);
    }
  });
  s.inflight = [...before, ...envelopes, ...after];
  notify(chatId);
}

// ── Artifact cards, live (docs/ARTIFACTS.md → "Live updates") ─────────
//
// A card is a durable row; these keep the transcript in step between
// pages, from the envelopes alone:
//   - a card a durable page already holds is patched in that row;
//   - a NEW card at the end of the conversation rides `inflight` as a
//     slim `doc_show` or call `capture_changed` envelope, so it takes its place in arrival order
//     (after the user message and tool call that showed it, before the
//     reply) — inflight rows have no real timestamps to sort a durable
//     row among. It is dropped the moment a durable page carries the row
//     (dropCompletedTurnEnvelopes) and survives a turn-buffer snapshot
//     (mergeTurnSnapshot);
//   - a card that belongs EARLIER than the loaded tail (a meeting
//     restored or re-linked into this chat) is inserted into `durable`
//     at its time, when that time is inside what is loaded.

type ArtifactShowEnvelope = Extract<ParleyEnvelope, { type: 'doc_show' }>;

type CallCardEnvelope = Extract<ParleyEnvelope, { type: 'capture_changed' }> & { card: ConversationItem };

function isArtifactShow(e: ParleyEnvelope): e is ArtifactShowEnvelope | CallCardEnvelope {
  return (e.type === 'doc_show' || (e.type === 'capture_changed' && !!e.card)) && typeof e.artifact_id === 'string' && !!e.artifact_id;
}

type LiveRowsEnvelope = Extract<ParleyEnvelope, { type: 'live_rows' }>;

function isLiveRowsEnvelope(e: ParleyEnvelope): e is LiveRowsEnvelope {
  return e.type === 'live_rows' && Array.isArray((e as LiveRowsEnvelope).rows);
}

/** A live card / live-call line envelope whose row(s) `durableIds` holds. */
function isConfirmedLiveEnvelope(e: ParleyEnvelope, durableIds: Set<string>): boolean {
  if (isArtifactShow(e)) return durableIds.has(e.artifact_id!);
  if (isLiveRowsEnvelope(e)) return e.rows.every((r) => durableIds.has(r.parley_id));
  return false;
}

/** Drop live cards (and live-call lines) a just-merged page carries
 *  (load-earlier / load-later). */
function pruneConfirmedArtifactShows(s: ChatState): void {
  if (!s.inflight.some((e) => isArtifactShow(e) || isLiveRowsEnvelope(e))) return;
  const ids = new Set(s.durable.map((d) => d.parley_id).filter(Boolean)) as Set<string>;
  s.inflight = s.inflight.filter((e) => !isConfirmedLiveEnvelope(e, ids));
}

export interface LiveArtifactCard {
  /** `art_…` — the row's parley_id. */
  artifactId: string;
  /** Where it sits (ms): `displayed_at`, or a meeting's `started_at`. */
  timestampMs: number;
  artifact: ArtifactRef;
}

function artifactRowOf(card: LiveArtifactCard): ConversationItem {
  return {
    // Card rows page by their creation stamp, like every row Parley owns.
    id: card.timestampMs,
    role: 'notification',
    kind: 'artifact',
    parley_id: card.artifactId,
    content: `**${card.artifact.title}**`,
    timestamp: card.timestampMs,
    artifact: card.artifact,
  };
}

function artifactEnvelopeOf(chatId: string, card: LiveArtifactCard): ArtifactShowEnvelope | CallCardEnvelope {
  const a = card.artifact;
  if (a.capture_kind === 'live-call') {
    return {
      type: 'capture_changed', kind: 'artifact', chat_id: chatId,
      artifact_id: card.artifactId, card: artifactRowOf(card),
    };
  }
  return {
    type: 'doc_show', chat_id: chatId, title: a.title, content: '', format: a.format,
    doc_id: a.doc_id, displayed_at: card.timestampMs,
    artifact_id: card.artifactId, artifact_new: true,
    ...(a.path ? { path: a.path } : {}),
    ...(a.source ? { source: a.source } : {}),
    ...(a.capture_id ? { capture_id: a.capture_id } : {}),
    ...(typeof a.live === 'boolean' ? { live: a.live } : {}),
  };
}

/** Insert or update a card from a live envelope. `insert: false` only
 *  updates a card the chat already holds (`artifact_new: false`: an
 *  unknown card is further up than what is loaded). */
export function upsertArtifactCard(
  chatId: string, card: LiveArtifactCard, opts: { insert: boolean },
): 'updated' | 'inserted' | 'ignored' {
  const s = opts.insert ? getState(chatId) : peekState(chatId);
  if (!s || !card.artifactId) return 'ignored';
  const di = s.durable.findIndex((d) => d.parley_id === card.artifactId);
  if (di >= 0) {
    const prev = s.durable[di];
    s.durable[di] = { ...prev, artifact: { ...(prev.artifact ?? {}), ...card.artifact } as ArtifactRef };
    notify(chatId);
    return 'updated';
  }
  const ii = s.inflight.findIndex((e) => isArtifactShow(e) && e.artifact_id === card.artifactId);
  if (ii >= 0) {
    const prev = s.inflight[ii] as ArtifactShowEnvelope | CallCardEnvelope;
    const merged: LiveArtifactCard = {
      ...card,
      timestampMs: prev.type === 'capture_changed' ? normTs(prev.card) : prev.displayed_at ?? card.timestampMs,
      artifact: prev.type === 'capture_changed' ? { ...prev.card.artifact, ...card.artifact } : {
        doc_id: prev.doc_id || '', title: prev.title, format: prev.format || 'text',
        ...(prev.path ? { path: prev.path } : {}),
        ...(prev.source ? { source: prev.source } : {}),
        ...(prev.capture_id ? { capture_id: prev.capture_id } : {}),
        ...(typeof prev.live === 'boolean' ? { live: prev.live } : {}),
        ...card.artifact,
      },
    };
    s.inflight = s.inflight.slice();
    s.inflight[ii] = artifactEnvelopeOf(chatId, merged);
    notify(chatId);
    return 'updated';
  }
  if (!opts.insert) return 'ignored';
  // A floating jump window does not reach the tail: the page that
  // connects it will bring the card.
  if (s.pagination.hasMoreNewer) return 'ignored';
  const real = s.durable.filter((d) => d.role !== 'gap');
  let newest = 0;
  for (const d of real) newest = Math.max(newest, normTs(d));
  if (real.length && card.timestampMs < newest) {
    // Earlier than the loaded tail. Above everything loaded with more
    // history to page: scrolling up will fetch it in place.
    if (card.timestampMs < minNormTs(real) && s.pagination.hasMore) return 'ignored';
    let at = 0;
    for (let i = 0; i < s.durable.length; i++) {
      if (normTs(s.durable[i]) <= card.timestampMs) at = i + 1;
    }
    s.durable = [...s.durable.slice(0, at), artifactRowOf(card), ...s.durable.slice(at)];
  } else {
    s.inflight = [...s.inflight, artifactEnvelopeOf(chatId, card)];
  }
  notify(chatId);
  return 'inserted';
}

export function completeLiveAsk(chat: string, meta: import('./liveCall.ts').LiveMeta): void {
  if (!meta.user_message_id) return;
  const s = getState(chat);
  (s.liveCompletions ??= new Map()).set(meta.user_message_id, meta);
  notify(chat);
}

/** A live voice call's new lines (`live_rows` envelope, docs/LIVE_VOICE.md
 *  §Recording). Only into a chat that is loaded and whose tail is on
 *  screen — otherwise the next page read brings them. Rows already held
 *  (same parley_id, durable or inflight) are left alone. Returns how many
 *  were inserted.
 *
 *  Where a line goes follows the same rule as a live card
 *  (upsertArtifactCard): the projection draws every durable row before
 *  every inflight one, so while anything is inflight (the call's own card,
 *  an ask_agent turn) a line at the tail rides `inflight` too, in arrival
 *  order — after the card and after the agent's reply it followed (live
 *  #2: tail lines inserted into durable rendered ABOVE both). A line
 *  earlier than the loaded tail, or with nothing inflight, is a durable
 *  row placed by time. Inflight lines drop out once a durable page holds
 *  them (dropCompletedTurnEnvelopes / pruneConfirmedArtifactShows). */
export function insertLiveRows(chatId: string, rows: ConversationItem[]): number {
  const s = peekState(chatId);
  if (!s || !rows.length || s.pagination.hasMoreNewer) return 0;
  const have = new Set(s.durable.map((d) => d.parley_id).filter(Boolean));
  for (const e of s.inflight) if (isLiveRowsEnvelope(e)) for (const r of e.rows) have.add(r.parley_id);
  let newest = 0;
  for (const d of s.durable) if (d.role !== 'gap') newest = Math.max(newest, normTs(d));
  let durable = s.durable;
  let inflight = s.inflight;
  let added = 0;
  for (const row of rows) {
    if (!row.parley_id || (!row.live_ask?.validated && !hasSpokenText(row.content))) continue;
    const confirmed = confirmSpeech(s, row);
    if (have.has(row.parley_id)) {
      if (confirmed) notify(chatId);
      continue;
    }
    have.add(row.parley_id);
    const t = normTs(row);
    if (inflight.length && !(t < newest)) {
      inflight = [...inflight, liveRowsEnvelopeOf(chatId, row)];
      added += 1;
      continue;
    }
    unconfirmedLines.add(row);
    let at = durable.length;
    while (at > 0 && normTs(durable[at - 1]) > t) at -= 1;
    durable = [...durable.slice(0, at), row, ...durable.slice(at)];
    added += 1;
  }
  if (!added) return 0;
  s.durable = durable;
  s.inflight = inflight;
  notify(chatId);
  return added;
}

function liveRowsEnvelopeOf(chatId: string, row: ConversationItem): LiveRowsEnvelope {
  const ts = typeof row.timestamp === 'number' ? row.timestamp : normTs(row) / 1000;
  return {
    type: 'live_rows', chat_id: chatId,
    rows: [{
      parley_id: String(row.parley_id), item_id: row.item_id || String(row.parley_id), interrupted: row.interrupted, live_ask: row.live_ask,
      role: row.role === 'user' ? 'user' : 'assistant', content: row.content || '',
      created_at: ts, origin: 'live', kind: 'live',
    }],
  };
}

/** Withdraw a card (meeting discarded, unlinked, or moved to another chat). */
export function removeArtifactCard(chatId: string, artifactId: string): boolean {
  const s = peekState(chatId);
  if (!s || !artifactId) return false;
  const durable = s.durable.filter((d) => d.parley_id !== artifactId);
  const inflight = s.inflight.filter((e) => !(isArtifactShow(e) && e.artifact_id === artifactId));
  if (durable.length === s.durable.length && inflight.length === s.inflight.length) return false;
  s.durable = durable;
  s.inflight = inflight;
  notify(chatId);
  return true;
}

/** Append a single envelope (live SSE). The projection orders by
 *  array index; envelopes for unfrozen turns should arrive in
 *  user_message → tool_call/result → reply_delta → reply_final order. */
export function appendInflight(chatId: string, env: ParleyEnvelope): void {
  const s = getState(chatId);
  s.inflight.push(env);
  // A turn-ending final retires the working indicator; an interim
  // advisory (inactivity warning) does not.
  if (env.type === 'reply_final' && !env.interim) s.turnStatus = null;
  notify(chatId);
}

/** Record (or clear, with null) the chat's live turn-status text — the
 *  `status` envelope the backend plugin derives from the gateway's
 *  "⏳ Working — …" pulse, OR the empty-string placeholder a `typing`
 *  envelope sets before any heartbeat has arrived (see
 *  transcript/turnIndicator.ts). The projection turns it into the
 *  turn-status line at the bottom of the transcript, formatting `''`
 *  as "Thinking" (formatTurnStatus). Only `null` clears — `''` is a
 *  valid, distinct value from "no indicator" (Regression: the
 *  previous `text ? … : null` truthiness check silently collapsed the
 *  typing-only placeholder into a clear). */
export function setTurnStatus(chatId: string, text: string | null): void {
  const s = getState(chatId);
  const next = text !== null ? { text, at: Date.now() } : null;
  if (!next && !s.turnStatus) return;
  s.turnStatus = next;
  notify(chatId);
}

/** Whether background work runs for this chat (src/background/). Presence
 *  only — notifies on the line appearing or going, never on progress. */
export function setBackground(chatId: string, present: boolean): void {
  // Only for a chat that already has state: creating one here would make a
  // boot-restored, not-yet-fetched chat look loaded-and-empty.
  const s = states.get(chatId);
  if (!s || !!s.background === present) return;
  s.background = present ? { chatId } : null;
  notify(chatId);
}

/** Per chat, bumped by EVERY application of turn state — live brackets,
 *  an items page's turn_active / lifecycle fields, a list reconcile. A
 *  list fetch snapshots it: anything applied while the fetch was in
 *  flight is newer than the list and outranks its word. */
const turnStateSeqs = new Map<string, number>();
export function turnStateSeq(chatId: string): number { return turnStateSeqs.get(chatId) ?? 0; }
function bumpTurnStateSeq(chatId: string): void { turnStateSeqs.set(chatId, turnStateSeq(chatId) + 1); }
/** Snapshot of turnStateSeq for every chat (taken before a list fetch). */
export function liveTurnSeqSnapshot(): Map<string, number> { return new Map(turnStateSeqs); }

/** Record the authoritative live-turn flag for a chat. `false` also
 *  clears any heartbeat text: a turn the server says is over has no
 *  "Working…" to show (regression case — keep activity indicators consistent). */
export function setTurnActive(chatId: string, active: boolean | null): void {
  const s = getState(chatId);
  bumpTurnStateSeq(chatId);   // even a confirmation: it is newer than any list in flight
  const changed = s.turnActive !== active;
  // A turn the server says is over has no turn ids left either.
  if (active === false && s.activeTurns?.length) s.activeTurns = [];
  if (active === false && s.turnStatus) { s.turnStatus = null; }
  else if (!changed) return;
  s.turnActive = active;
  notify(chatId);
}

// ── Turn lifecycle (the gateway on_processing_start/complete) ─────────────
//
// When the backend brackets turns with turn_start/turn_end, those — and
// the items page's turn_active — are the ONLY things that start or end a
// turn. typing/status/reply_final keep their jobs (label text, bubbles)
// but stop being evidence of liveness: a straggler typing after the
// final used to flip turnActive back on and, with any unfinished tool
// row, left "Thinking" up for as long as the tab stayed open (field
// 2026-09-23). One backend per PWA, so the capability is global and
// sticky once seen.

let lifecycleBackend = false;

export function hasTurnLifecycle(): boolean { return lifecycleBackend; }

export function markTurnLifecycleBackend(): void {
  if (lifecycleBackend) return;
  lifecycleBackend = true;
  // Stamp chats that already exist so projection (a pure function of
  // ChatState) sees the capability without reading module state.
  for (const [chatId, s] of states) { s.turnLifecycle = true; notify(chatId); }
}

/** Test-only: forget the capability between scenarios. */
export function resetTurnLifecycleBackend(): void { lifecycleBackend = false; }

const TERMINAL_ACKS = new Set<TurnAck>(['success', 'failure', 'cancelled']);

/** Bumped on every live turn_start/turn_end per chat. A history fetch
 *  snapshots it at issue time: if it moved by the time the page lands,
 *  the page's turn_active predates what the stream already told us and
 *  must not overrule it (a page requested just before turn_start used to
 *  report the new turn idle). */
const liveTurnSeqs = new Map<string, number>();

export function liveTurnSeq(chatId: string): number { return liveTurnSeqs.get(chatId) ?? 0; }

function bumpLiveTurnSeq(chatId: string): void { liveTurnSeqs.set(chatId, liveTurnSeq(chatId) + 1); bumpTurnStateSeq(chatId); }

function setAck(s: ChatState, umid: string | undefined, ack: TurnAck): void {
  if (!umid) return;
  s.turnAcks = { ...(s.turnAcks ?? {}), [umid]: ack };
  if (s.awaitingStart && umid in s.awaitingStart) {
    const { [umid]: _gone, ...rest } = s.awaitingStart;
    s.awaitingStart = rest;
  }
}

/** How long an echoed own send may wait for its turn_start with the dots
 *  up. The gateway starts a turn within a moment of the message; a message that
 *  never gets one (a command the gateway handles without a turn) must not keep
 *  "Thinking" up for long. */
export const AWAIT_START_MS = 15_000;

/** Lifecycle backend: the user_message echo of our own send arrived — the
 *  pendingSend is about to be cleared, but its turn has not started yet.
 *  Keep it as "awaiting turn_start" (projection.ts) so the indicator does
 *  not drop between the echo and turn_start (2026-12-16: it went off ~20 ms
 *  after every send). Re-notifies when the window lapses. */
export function noteOwnSendEchoed(chatId: string, messageId: string): void {
  if (!lifecycleBackend) return;
  const s = getState(chatId);
  const p = s.pendingSends.find((x) => x.messageId === messageId);
  if (!p || p.failed || s.turnAcks?.[messageId]) return;
  s.awaitingStart = { ...(s.awaitingStart ?? {}), [messageId]: p.sentAt };
  const left = AWAIT_START_MS - (Date.now() - p.sentAt);
  if (left > 0) setTimeout(() => notify(chatId), left + 50);
}

/** Live turn_start. Replays apply too: the ring replays in order, so a
 *  replayed start is always followed by its end if one happened. */
export function noteTurnStart(chatId: string, turnId: string, userMessageId?: string): void {
  markTurnLifecycleBackend();
  bumpLiveTurnSeq(chatId);
  const s = getState(chatId);
  const turns = s.activeTurns ?? [];
  if (!turns.includes(turnId)) s.activeTurns = [...turns, turnId];
  setAck(s, userMessageId, 'processing');
  s.turnActive = true;
  notify(chatId);
}

/** Live turn_end. The chat goes idle when the gateway reports no other turn
 *  running (`activeTurns` from the plugin; our own set as a fallback). */
export function noteTurnEnd(
  chatId: string, turnId: string, userMessageId: string | undefined,
  outcome: TurnAck, remaining?: number,
): void {
  markTurnLifecycleBackend();
  bumpLiveTurnSeq(chatId);
  const s = getState(chatId);
  s.activeTurns = (s.activeTurns ?? []).filter((t) => t !== turnId);
  setAck(s, userMessageId, TERMINAL_ACKS.has(outcome) ? outcome : 'success');
  const idle = typeof remaining === 'number' ? remaining <= 0 : s.activeTurns.length === 0;
  if (idle) {
    s.activeTurns = [];
    s.turnActive = false;
    s.turnStatus = null;
  }
  notify(chatId);
}

/** The items page's lifecycle fields. Server marks win, except that a
 *  page fetched before a turn_end we already applied can't walk a
 *  finished mark back to 👀. A page saying the chat is idle retires any
 *  👀 it doesn't vouch for — that turn's end was lost (gateway restart). */
export function applyServerTurnMeta(
  chatId: string,
  meta: { turnLifecycle?: boolean; turnAcks?: Record<string, string>; turnActive?: boolean },
): void {
  if (meta.turnLifecycle !== true) return;
  markTurnLifecycleBackend();
  const s = getState(chatId);
  bumpTurnStateSeq(chatId);
  const next: Record<string, TurnAck> = { ...(s.turnAcks ?? {}) };
  if (meta.turnActive === false) {
    s.activeTurns = [];
    for (const [k, v] of Object.entries(next)) if (v === 'processing') delete next[k];
  }
  for (const [k, raw] of Object.entries(meta.turnAcks ?? {})) {
    const v = raw as TurnAck;
    if (v !== 'processing' && !TERMINAL_ACKS.has(v)) continue;
    if (v === 'processing' && next[k] && TERMINAL_ACKS.has(next[k])) continue;
    next[k] = v;
  }
  s.turnAcks = next;
  notify(chatId);
}

/** Drain through one completed reply. If the user starts another turn
 *  before the post-final durable refresh lands, envelopes after this
 *  reply_final survive. */
export function clearInflightThroughReplyFinal(chatId: string, messageId: string): void {
  if (!messageId) return;
  const s = getState(chatId);
  if (!s.inflight.length) return;
  const idx = s.inflight.findIndex((e) =>
    e.type === 'reply_final' && (e as { message_id?: string }).message_id === messageId,
  );
  if (idx < 0) return;
  s.inflight = s.inflight.slice(idx + 1);
  notify(chatId);
}

/** Add an optimistic user send. Dedup'd by messageId. */
export function addPendingSend(chatId: string, send: PendingSend): void {
  // Committing a send IS the start of a turn: flip the authoritative flag
  // optimistically so a chat the server last reported idle shows its dots
  // at once (the items page will confirm; a live reply_final clears it).
  // A lifecycle backend needs no guess: the projection covers the gap
  // until turn_start with the young un-acked send itself, and a guess
  // here would stick if the turn never started.
  const st = getState(chatId);
  if (!lifecycleBackend && st.turnActive !== true) { st.turnActive = true; }
  // Replying means you've caught up: retire the "New" divider (2026-10-13)
  // and tell listeners (markUnreadFrom clears a sticky unread mark).
  st.unreadFrom = null;
  try { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('parley:user-send', { detail: { chatId } })); } catch { /* non-DOM */ }
  const s = getState(chatId);
  if (s.pendingSends.find(p => p.messageId === send.messageId)) return;
  s.pendingSends.push(send);
  notify(chatId);
}

/** Update the text of an in-flight pending send. Used by the live
 *  dictation streaming bubble — as the WebRTC bridge emits new
 *  interim transcripts, the bubble's text grows. */
export function updatePendingSend(chatId: string, messageId: string, text: string): void {
  const s = getState(chatId);
  const p = s.pendingSends.find(p => p.messageId === messageId);
  if (!p) return;
  if (p.text === text) return;
  p.text = text;
  notify(chatId);
}

/** Read a pending send (e.g. to restore attachments on Retry). */
export function getPendingSend(chatId: string, messageId: string): PendingSend | null {
  const s = getState(chatId);
  return s.pendingSends.find(p => p.messageId === messageId) ?? null;
}

/** The proxy accepted the POST (2xx): one tick. A later echo clears the
 *  pending send altogether (two ticks). */
export function markPendingSendAccepted(chatId: string, messageId: string): void {
  const s = getState(chatId);
  const p = s.pendingSends.find(p => p.messageId === messageId);
  if (!p || p.accepted) return;
  p.accepted = true;
  p.failed = false;
  notify(chatId);
}

export function markPendingSendFailed(chatId: string, messageId: string): void {
  const s = getState(chatId);
  const p = s.pendingSends.find(p => p.messageId === messageId);
  if (!p) return;
  p.failed = true;
  notify(chatId);
}

export function clearPendingSend(chatId: string, messageId: string): void {
  const s = getState(chatId);
  const i = s.pendingSends.findIndex(p => p.messageId === messageId);
  if (i < 0) return;
  s.pendingSends.splice(i, 1);
  notify(chatId);
}

/** Drop all state for a chat. Used on session deletion. */
/** UPSERT an owner-scoped decoration (system line, memo card). Keyed —
 *  a replay can't duplicate it, a repaint can't orphan it (hardening
 *  phase 4; previously these were keyless DOM appends the reconciler
 *  had to preserve by exception). Upsert-by-key makes re-seeding
 *  (boot restore, view-commit reseed) idempotent. */
export function addDecoration(chatId: string, deco: Decoration): void {
  const s = getState(chatId);
  const idx = s.decorations.findIndex(d => d.key === deco.key);
  s.decorations = idx >= 0
    ? [...s.decorations.slice(0, idx), deco, ...s.decorations.slice(idx + 1)]
    : [...s.decorations, deco];
  notify(chatId);
}

/** Remove a decoration by key (memo sent/discarded). No-op when the
 *  key isn't present. */
export function removeDecoration(chatId: string, key: string): void {
  const s = getState(chatId);
  const next = s.decorations.filter(d => d.key !== key);
  if (next.length === s.decorations.length) return;
  s.decorations = next;
  notify(chatId);
}

export function clearAll(chatId: string): void {
  states.delete(chatId);
  notify(chatId);
}

/** Subscribe to per-chat state changes. The callback fires AFTER every
 *  mutator; the reconciler decides whether the change is for the
 *  currently-viewed chat and re-renders. Returns an unsubscribe fn. */
export function subscribe(fn: (chatId: string) => void): () => void {
  subscribers.add(fn);
  return () => { subscribers.delete(fn); };
}

function notify(chatId: string): void {
  for (const fn of subscribers) {
    try { fn(chatId); } catch (e) { console.error('[transcript-store] subscriber threw:', e); }
  }
}

/** Preserve the first display key even when history wins the race with
 * live_rows. Never infer identity from the words (repeated phrases). */
function confirmSpeech(state: ChatState, row: ConversationItem): boolean {
  if (!row.item_id || !row.parley_id || !row.content) return false;
  const line = state.speech?.slice().reverse().find(l => !l.storedKey && l.role === row.role && l.item === row.item_id);
  if (!line) return false;
  line.storedKey = row.parley_id;
  line.live_ask = row.live_ask ?? line.live_ask;
  line.final = true;
  line.text = row.content;
  if (line.role === 'user') line.visible = line.text;
  if (row.interrupted) line.interrupted = true;
  return true;
}

export function receiveSpeech(chat: string, key: string, item: string,
  event: { live_ask?: import('./liveCall.ts').LiveMeta; role: 'user' | 'assistant'; text: string; is_final: boolean; interrupted?: boolean },
  now: number, audible: boolean): void {
  if (!item || (!event.live_ask?.validated && !hasSpokenText(event.text))) return;
  const state = getState(chat);
  const lines = state.speech ??= [];
  let line = lines.find(l => l.key === key);
  if (!line) {
    // The stored row can beat the first DC packet on independent transports.
    if (state.durable.some(r => r.item_id === item && r.role === event.role)
      || state.inflight.some(e => isLiveRowsEnvelope(e) && e.rows.some(r => r.item_id === item && r.role === event.role))) return;
    line = { key, item, live_ask: event.live_ask, timestamp: now, role: event.role, text: '', visible: '', final: false };
    lines.push(line);
  }
  if (line.interrupted || (line.final && !event.interrupted)) return;
  line.text = event.text.trim();
  line.final = event.is_final;
  if (event.interrupted) line.interrupted = true;
  else if (!advanceSpeech(line, now, audible) && !event.is_final) return;
  notify(chat);
}

export function endSpeech(chat: string): void {
  const state = peekState(chat);
  if (!state?.speech?.length) return;
  state.speech = state.speech.filter(line => line.storedKey);
  for (const line of state.speech) {
    if (line.role === 'assistant' && provisional(line)) line.interrupted = true;
  }
  notify(chat);
}

export function tickSpeech(chat: string, now: number, audible: boolean, interrupt = false): boolean {
  let changed = false;
  let speaking = false;
  for (const line of peekState(chat)?.speech ?? []) {
    if (line.role !== 'assistant' || !provisional(line)) continue;
    if (interrupt) {
      line.interrupted = true;
      changed = true;
    } else {
      if (advanceSpeech(line, now, audible)) changed = true;
      if (provisional(line) && line.started != null) speaking = true;
    }
  }
  if (changed) notify(chat);
  return speaking;
}
