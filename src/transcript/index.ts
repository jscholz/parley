/**
 * @fileoverview Crack A — transcript pipeline bootstrap.
 *
 * Wires the store → projection → reconciler chain to the live
 * transcript element. Called once from main.ts boot. After this,
 * every mutation through the store (setDurable, appendInflight,
 * addPendingSend, …) automatically re-renders the active chat.
 *
 * Background-chat events still mutate the store but the reconciler
 * skips them — they re-render on the next session switch.
 */

import { project } from './projection.ts';
import { reconcile, resetActivityExpandState } from './reconciler.ts';
import { getState, subscribe } from './store.ts';
import { isBatchingLiveRender, registerRenderFlusher } from './renderBatch.ts';
import { noteRender } from '../util/renderLoopGuard.ts';
import type { BubbleSpec } from './types.ts';
import { isDurableMessageKey } from './keys.ts';
import { reportIncident } from '../perfWatch.ts';
import {
  scheduleSnapshotPersist, runWithScrollSaveSuppressed, autoScroll,
  prependHistory, suppressServerLazyLoadFor,
  restoreDomAnchor, lastUserScrollGestureAt, noteAbsoluteScrollSeat,
  clearEdgeLoaderIfIdle,
} from '../chat.ts';

let getTranscriptEl: () => HTMLElement | null = () => document.getElementById('transcript');
let getFocusedChatId: () => string | null = () => null;

/** Transcript elements we've already wired the loading-label cleanup
 *  observer onto — guards against attaching a second observer if
 *  showTranscriptLoading fires more than once against the same node. */
const labelCleanupWired = new WeakSet<HTMLElement>();

/** `.transcript-loading` has three legitimate clear sites (this file's
 *  rerenderInto, plus main.ts's new-chat/meeting-session shells, which
 *  supersede an in-flight resume and clear the class directly without
 *  going through rerenderInto). Chasing every clear site to also remove
 *  the label would leave the label's lifecycle hostage to code this
 *  module doesn't own. Instead: the label is a pure function of the
 *  class. Wire it once per transcript element so ANY removal of
 *  `.transcript-loading` — present or future call site — clears the
 *  label too, without those sites needing to know the label exists. */
function ensureLoadingLabelCleanup(el: HTMLElement): void {
  if (labelCleanupWired.has(el)) return;
  labelCleanupWired.add(el);
  new MutationObserver(() => {
    if (!el.classList.contains('transcript-loading')) {
      el.querySelector(':scope > .transcript-loading-label')?.remove();
    }
  }).observe(el, { attributes: true, attributeFilter: ['class'] });
}

export interface BindOpts {
  transcriptEl: () => HTMLElement | null;
  getFocusedChatId: () => string | null;
}

/** Wire the store to the DOM. Returns an unsubscribe fn (mainly for
 *  tests; production never unbinds). */
export function bindTranscriptPipeline(opts: BindOpts): () => void {
  getTranscriptEl = opts.transcriptEl;
  getFocusedChatId = opts.getFocusedChatId;
  return subscribe((chatId) => {
    // Gate on the FOCUSED chat (optimistic ?? viewed) — the same pointer
    // that drives the drawer highlight — so the transcript always agrees
    // with the highlight. Skip ONLY when focus is set AND explicitly
    // differs; a null focus (boot before any switch, fresh-PWA-first-send
    // before any drawer click) renders the change — there's no other chat
    // on screen to protect.
    //
    // #255: gating on the COMMITTED `viewed` pointer instead leaked the
    // outgoing chat's live reply during a cold/slow switch — viewed lags
    // for the whole load (it only commits when the incoming transcript
    // renders) while the highlight already shows the target, so a busy
    // chat's reply_delta painted into the on-screen transcript.
    const focused = getFocusedChatId();
    if (focused && chatId !== focused) return;
    // Loop guard: past 100 renders/s for one chat, report once and drop to
    // one render per frame so a store↔render cycle can't hang the page.
    if (noteRender(chatId)) { deferRender(chatId); return; }
    // A high-frequency server event (stream chunk, status / typing pulse):
    // one pass on the next frame instead of one per store change
    // (renderBatch.ts). Everything else renders now.
    if (isBatchingLiveRender()) { deferRender(chatId); return; }
    rerenderInto(chatId);
  });
}

/** Switch-then-load: blank the transcript + show the loading spinner
 *  IMMEDIATELY when the user clicks a different chat row, before the
 *  incoming transcript is ready. Pure in-DOM operation — empties the
 *  rendered content and adds the `.transcript-loading` class (the CSS
 *  spinner fades in after 200ms; a fast cache hit clears it first via
 *  rerenderInto's `specs.length > 0` removal so no flash). Decoupled
 *  from any IDB persistence: the click handler calls this synchronously,
 *  and "which session is viewed" stays on its existing async path. This
 *  is why it can't reintroduce the IDB-pagehide race that reverted the
 *  prior attempt — nothing here writes to (or awaits) IndexedDB.
 *
 *  OWNER-ONLY (hardening invariant #4, one loading signal): the sole
 *  legal caller is sessionDrawer.resume()'s mem-gate fall-through — the
 *  rung that has verified we hold NO paintable bytes in memory. Do not
 *  add call sites; a spinner armed anywhere else will fight the paint
 *  ladder (stale-paint-then-reconcile paints CONTENT on every rung that
 *  has any).
 *
 *  `label` (UX_DETERMINISM_PLAN Phase 0 #2) names the target underneath
 *  the spinner — e.g. "Opening Time management…" — so the blank pane
 *  during a slow switch says where it's going instead of just spinning.
 *  Rendered as a real DOM element (not `::after` content) tagged
 *  `data-island` so the reconciler's keyed-child sweep leaves it in place
 *  across any windowed-replay batches that land while it's showing (see
 *  reconciler.ts's TRANSCRIPT OWNERSHIP CONTRACT). rerenderInto below
 *  removes it in the same step that clears `.transcript-loading`. */
export function showTranscriptLoading(label: string): void {
  const el = getTranscriptEl();
  if (!el) return;
  // Switching chats: forget per-row tool-list expand choices so the incoming
  // chat's (and this chat's, on switch-back) tool lists default collapsed —
  // old tool runs are long + rarely interesting.
  // Cold load starts with an empty map already.
  resetActivityExpandState();
  // Emptying the transcript collapses its scrollHeight and fires a
  // synthetic scroll-to-0 event while the LEAVING chat is still the
  // viewed one. Suppress the scroll listener's position-save across the
  // clear so that synthetic scroll doesn't clobber the leaving chat's
  // just-saved position with a garbage (empty-transcript) anchor.
  runWithScrollSaveSuppressed(() => {
    el.innerHTML = '';
  });
  el.classList.add('transcript-loading');
  const labelEl = document.createElement('div');
  labelEl.className = 'transcript-loading-label';
  labelEl.setAttribute('data-island', 'transcript-loading-label');
  labelEl.textContent = label;
  el.appendChild(labelEl);
  ensureLoadingLabelCleanup(el);
}

/** Force a re-render of the active chat. Call after a session-switch
 *  finishes (the store mutations may have run while a different chat
 *  was viewed, so the subscriber skipped them). */
export function rerenderActive(): void {
  const chatId = getFocusedChatId();
  if (!chatId) return;
  rerenderInto(chatId);
}

const deferredRenders = new Set<string>();
function deferRender(chatId: string): void {
  if (deferredRenders.has(chatId)) return;
  deferredRenders.add(chatId);
  // A synchronous render (or a flush) in the meantime already painted this
  // chat's latest state and cleared the mark — then this is a no-op.
  const run = () => { if (deferredRenders.has(chatId)) renderDeferred(chatId); };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run); else setTimeout(run, 16);
}

/** Render a chat that was marked pending — if it is still the one on
 *  screen (focus may have moved since the mark was set). */
function renderDeferred(chatId: string): void {
  deferredRenders.delete(chatId);
  const focused = getFocusedChatId();
  if (focused && chatId !== focused) return;
  rerenderInto(chatId);
}

/** Paint everything batched events left pending, now (renderBatch.ts:
 *  an unbatched server event calls this before it runs). */
function flushDeferredRenders(): void {
  if (deferredRenders.size === 0) return;
  for (const chatId of [...deferredRenders]) renderDeferred(chatId);
}
registerRenderFlusher(flushDeferredRenders);

/** Passes run, for the batching smoke and for anyone counting. */
let renderPasses = 0;
export function renderPassCount(): number { return renderPasses; }

function rerenderInto(chatId: string): void {
  const el = getTranscriptEl();
  if (!el) return;
  // This pass paints the store's current state, which includes whatever a
  // batched event left pending for this chat.
  deferredRenders.delete(chatId);
  renderPasses++;
  const specs = project(getState(chatId));
  // Windowed replay (feedback-before-payload phase 2): while a session-
  // switch backfill is in flight, render only the resolved window slice —
  // the pump below grows it in time-sliced batches until it covers the
  // whole projection. Steady state (no window) renders the full spec
  // list: off-screen render cost is handled by CSS `content-visibility:
  // auto` on `.line`, and scroll stability by the browser's native
  // scroll anchoring (`overflow-anchor: auto`) plus chat.ts's WKWebView
  // settle compensator.
  let renderSpecs = specs;
  if (replayWindow) {
    if (replayWindow.chatId === chatId) {
      const slice = windowSlice(el, specs);
      if (slice) renderSpecs = slice;
      else { dropWindow(); clearEdgeLoaderIfIdle(); }   // complete / ineligible → full render
    } else {
      // A render for a different chat means focus moved without a new
      // replay request (e.g. new-chat placeholder) — the old window is
      // dead; drop it so its pump can't touch the wrong session.
      dropWindow();
    }
  }
  // batchBubbles: never run chat.addLine's per-bubble autoScroll +
  // whole-transcript snapshot persist here — this function already does
  // ONE autoScroll and ONE debounced persist after the reconcile (below).
  // Per-bubble, they made a render O(n²): each new bubble forced a layout
  // and cloned + serialized the entire transcript so far. Field 2026-10-16
  // (laptop dev-mode log): boot resume of a chat with 2,879 cached rows
  // froze the page for 10.7 s and every click queued behind it.
  reconcile(el, renderSpecs, { batchBubbles: true });
  // Switch-then-load: the row-click handler sets .transcript-loading
  // synchronously when flipping focus to a new chat. Clear it as soon
  // as the first non-empty render lands so the spinner disappears
  // when content arrives (whether from cache or server). The named
  // loading label (Phase 0 #2) clears synchronously here too — the
  // MutationObserver in ensureLoadingLabelCleanup is a backstop for the
  // OTHER clear sites, not the primary path.
  if (renderSpecs.length > 0) {
    el.classList.remove('transcript-loading');
    el.querySelector(':scope > .transcript-loading-label')?.remove();
  }
  // Follow the tail while streaming: when a reply_delta grows the last
  // assistant bubble (an UPDATE, not a create — so per-bubble autoScroll
  // doesn't fire), keep the live edge in view. autoScroll() is a no-op
  // unless the user is pinned to the bottom, so a scrolled-up reader is
  // never yanked, and a mid-chat restore (which sets pinnedToBottom=false
  // and scrolls last) wins over this.
  autoScroll();
  scheduleSnapshotPersist();
}

// ── Windowed replay + time-sliced backfill (field 2026-08-02 follow-up) ──
//
// A session-switch replay of a huge transcript used to project +
// reconcile EVERY durable row in one synchronous task — 1.4-1.6s of
// main-thread block on a 180-row fat-markdown chat (measured headless),
// during which typing/scrolling/another switch stalled. The fix is a
// two-phase render:
//
//   1. The switch's first render paints only the region the user will
//      actually see: a tail window (switch-back lands pinned-to-bottom)
//      or a window around the saved scroll anchor (mid-history restore).
//   2. A pump grows the window in adaptive batches (~40ms budget each,
//      one per frame) until it covers the full projection: DOWNWARD to
//      the tail first (appends below the viewport never move content),
//      then UPWARD via chat.prependHistory, whose DOM-anchor re-seat
//      keeps the first-visible bubble at its exact offset through every
//      prepend (same contract as scroll-back pagination).
//
// Cancellation is structural: the pump re-checks identity (replayWindow
// === its state object) and focus every tick, so a second resume() or
// any focus change kills in-flight backfill with no orphan paints.
// Degradation is structural too: if the window's keys vanish from the
// projection (wholesale server replace, drill splice) or a gap row
// appears (#227 splice), the pump bails to ONE full render — correct,
// just not sliced.
//
// The window is requested (requestWindowedReplay) BEFORE the store
// mutation that triggers the subscriber render, and resolved lazily on
// the first rerenderInto against the actual projection — the specs
// don't exist until the store mutation lands.

interface ReplayWindowState {
  /** First paint after page load over a (partial) boot snapshot — see resolveWindow. */
  overPartialSnapshot?: boolean;
  chatId: string;
  /** Saved-scroll anchor the initial window must contain (mid-history
   *  restore); null → tail window. */
  anchorKey: string | null;
  /** The saved anchor's viewport offset. While the user hasn't gestured
   *  since the window was armed, every prepend batch re-seats THIS
   *  anchor at THIS offset (not the transient first-visible bubble):
   *  each restoreDomAnchor call bumps the restore generation and would
   *  otherwise KILL the switch-restore's convergence loop mid-settle,
   *  locking in `content-visibility` placeholder drift (field: the
   *  scroll-mid-history-survives-switch regression — restored view
   *  ended 5 bubbles above the saved anchor). */
  anchorOffsetPx: number | null;
  /** Arm time — a user scroll gesture at/after this yields anchor
   *  authority back to the relative (first-visible) hold so the pump
   *  never fights the user's reading position. */
  armedAt: number;
  /** Keys are resolved against the live projection on first render. */
  resolved: boolean;
  /** Oldest rendered spec key. */
  startKey: string | null;
  /** Newest rendered spec key; null = window reaches through the tail
   *  (includes live/inflight rows as they append). */
  endKey: string | null;
  /** Adaptive rows-per-batch for the pump. */
  batchRows: number;
  pumpScheduled: boolean;
  /** Bounded mount: how many rows, counted from the tail, the pump mounts
   *  before it parks. Infinity = mount the whole buffer (the pre-bound
   *  behaviour; also every platform without native scroll anchoring). */
  targetMounted: number;
  /** The pump reached `targetMounted` and stopped. The window stays: every
   *  render paints `startKey … tail`, older rows live in the store only,
   *  and a scroll toward the top resumes the pump (mountEarlierFromMemory). */
  parked: boolean;
  /** The window has parked at least once since it was armed. */
  everParked: boolean;
  /** The open is AT a message (Activity row, notification, pin from
   *  another chat): `anchorKey` is that message, not a saved position. */
  forTarget: boolean;
  /** A message the next render must contain (a jump within the chat that
   *  is already on screen): the window grows up to it, never shrinks. */
  includeKey: string | null;
  /** Resolved when the pump next parks, completes or is dropped. */
  waiters: Array<() => void>;
}

let replayWindow: ReplayWindowState | null = null;

/** Don't window transcripts below this row count — the full render is
 *  already fast and the pump machinery would be pure overhead. */
const WINDOW_MIN_TOTAL = 80;
/** Initial suffix rows for a tail-anchored (at-bottom / no-save) switch:
 *  roughly two viewports of typical bubbles. */
const WINDOW_TAIL_ROWS = 30;
/** Rows above/below the saved anchor for a mid-history restore window. */
const WINDOW_ANCHOR_ABOVE = 12;
const WINDOW_ANCHOR_BELOW = 24;
/** If windowing would defer fewer rows than this, render full — not
 *  worth a pump cycle. */
const WINDOW_MIN_REMAINDER = 24;
/** Per-batch main-thread budget. Batch size adapts toward it. */
const BACKFILL_BUDGET_MS = 40;
const BACKFILL_MIN_BATCH = 8;
const BACKFILL_MAX_BATCH = 120;

// ── Bounded mount (2026-11-29) ──────────────────────────────────────────
//
// A chat's local cache keeps every row ever loaded (sessionCache.ts, up to
// 5,000), and until now every open put ALL of it on screen: his main chat
// was 929 rows / 79,000 DOM nodes after each reload. `content-visibility`
// spares layout and paint for off-screen rows, not style recalculation,
// the accessibility tree, DOM queries or the per-row reconcile — rig, 930
// rows vs 150, accessibility mode on: worst key after a reload 328 vs
// 32 ms, after switching back 320–400 vs 32 ms, longest block while a
// reply streams 330 vs 51 ms (smoke long-chat-stays-responsive).
//
// So the pump above now PARKS once this many rows are mounted, counted
// from the tail (more when the saved reading position sits higher: the
// window always runs from above that position through the tail). The
// cache and the in-memory store are untouched; only what is mounted is
// bounded. Scrolling toward the top mounts the next step from memory —
// no network, no spinner — through the same prepend-and-hold path as
// before. Nothing is ever unmounted while a chat is on screen: the bound
// is re-applied only the next time the chat is opened, when the scroll
// position is being established anyway.
//
// History, so this is not rebuilt wrongly: the 2026-05-24 JS virtualizer
// recycled rows during scroll and fought `content-visibility` and scroll
// anchoring (removed 05-27, 58a13dd). That design relied on a 200-row page
// cap to bound the DOM; 9c143f6 (05-29) made the cache non-shrinking and
// the cap went with it. This restores a bound without recycling anything.
//
// Only where the scroller anchors natively (`overflow-anchor`): there a
// prepend above the viewport moves nothing. WKWebView has had no anchoring
// and drops scroll corrections during a momentum fling, so prepending under
// a finger there is the one case docs/UX_DETERMINISM_PLAN.md says cannot be
// compensated — iOS keeps mounting everything until Stage B of that plan
// (and until the bound has been tried on a device).
// Kill switch: localStorage `parley_mount_all` = "1".
/** Rows mounted from the tail when a chat opens at its latest message. */
export const MOUNT_BUDGET_ROWS = 150;
/** Rows kept mounted above a saved mid-history reading position. */
const MOUNT_ANCHOR_MARGIN_ROWS = 40;
/** Rows mounted per scroll-up step. */
const MOUNT_STEP_ROWS = 100;
/** Rows above a jump target that are mounted with it. */
const MOUNT_JUMP_CONTEXT_ROWS = 12;
/** Fewer unmounted rows than this are not worth holding back. */
const MOUNT_MIN_HELD_BACK = 40;
/** Distance from the top edge at which the next step is mounted. */
export const MOUNT_EARLIER_THRESHOLD_PX = 2500;

/** Why the platform mounts everything, or null where the bound applies. */
function unboundedPlatform(el: HTMLElement): string | null {
  try { if (localStorage.getItem('parley_mount_all') === '1') return 'kill-switch'; } catch { /* private mode */ }
  if (typeof navigator !== 'undefined'
    && (/iPhone|iPad|iPod/.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))) return 'ios';
  if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function' || !CSS.supports('overflow-anchor', 'auto')) return 'no-scroll-anchoring';
  try { return getComputedStyle(el).getPropertyValue('overflow-anchor') !== 'none' ? null : 'no-scroll-anchoring'; } catch { return 'no-scroll-anchoring'; }
}
function boundedMount(el: HTMLElement): boolean { return unboundedPlatform(el) === null; }
/** True where a long chat mounts a bounded window (this platform, now). */
export function mountIsBounded(): boolean {
  const el = getTranscriptEl();
  return !!el && boundedMount(el);
}

// ── What was mounted, and why (2026-12-01) ──────────────────────────────
// The first field tab on the bound showed a chat with 839 rows on screen
// and nothing said why. Every decision to mount a long chat in full now
// leaves a reason: in the responsiveness watch's context (`mount`), and —
// where the bound applies and the chat is long — as a `mount-all` record
// that `scripts/perf-report.mjs` lists by reason.
let lastMount: { chat: string; why: string; n: number } | null = null;
const mountAllReported = new Map<string, number>();
/** Reasons that are the design working, not a hole in it. */
const EXPECTED_FULL_MOUNT = new Set(['short-chat', 'few-held-back', 'scrolled-to-top', 'position-near-top']);
function noteMount(chatId: string, why: string, n: number): void {
  lastMount = { chat: chatId, why, n };
  if (why === 'bounded' || EXPECTED_FULL_MOUNT.has(why) || n < 300) return;
  const el = getTranscriptEl();
  if (!el || !boundedMount(el)) return;   // platform mounts everything by design
  const k = `${chatId}:${why}`;
  const now = Date.now();
  if (now - (mountAllReported.get(k) || 0) < 300_000) return;
  mountAllReported.set(k, now);
  try { reportIncident('mount-all', { why, rows: n }); } catch { /* the watch is best effort */ }
}
/** For the responsiveness watch: "150/839 bounded", "839/839 all:jump". */
export function mountSummary(): string {
  const el = getTranscriptEl();
  const chat = getFocusedChatId();
  if (!el || !chat) return '';
  const n = project(getState(chat)).length;
  const mounted = el.querySelectorAll(':scope > [data-key]').length;
  const w = replayWindow;
  if (w && w.chatId === chat && w.resolved) return `${mounted}/${n} ${w.parked ? 'bounded' : 'mounting'}`;
  const why = lastMount && lastMount.chat === chat ? lastMount.why : (unboundedPlatform(el) || 'short-chat');
  return `${mounted}/${n} all:${why}`;
}

/** Rows to mount, from the tail, for a window over `n` rows whose saved
 *  reading position is row `anchorIdx` (-1: reading the latest). */
let mountTargetWhy = 'bounded';
function mountTarget(el: HTMLElement, n: number, anchorIdx: number): number {
  const off = unboundedPlatform(el);
  if (off) { mountTargetWhy = off; return Infinity; }
  let want = MOUNT_BUDGET_ROWS;
  if (anchorIdx >= 0) want = Math.max(want, n - (anchorIdx - MOUNT_ANCHOR_MARGIN_ROWS));
  if (n - want < MOUNT_MIN_HELD_BACK) {
    mountTargetWhy = n - MOUNT_BUDGET_ROWS < MOUNT_MIN_HELD_BACK ? 'few-held-back' : 'position-near-top';
    return Infinity;
  }
  mountTargetWhy = 'bounded';
  return want;
}

function settleWaiters(w: ReplayWindowState): void {
  const ws = w.waiters;
  w.waiters = [];
  for (const fn of ws) { try { fn(); } catch { /* a waiter's own problem */ } }
}

/** Replace/drop the active window. Anyone waiting on it is released. */
function dropWindow(): void {
  const w = replayWindow;
  replayWindow = null;
  if (w) settleWaiters(w);
}

/** Arm windowed rendering for the next replay of `chatId`. Call BEFORE
 *  the store mutation whose subscriber render should be windowed.
 *  `anchorKey` (saved mid-history scroll anchor) guarantees the initial
 *  window contains that bubble so restoreDomAnchor can seat it. */
export function requestWindowedReplay(
  chatId: string,
  opts: { anchorKey?: string | null; anchorOffsetPx?: number | null; overPartialSnapshot?: boolean; forTarget?: boolean } = {},
): void {
  dropWindow();
  replayWindow = {
    targetMounted: Infinity,
    parked: false,
    everParked: false,
    forTarget: !!opts.forTarget,
    includeKey: null,
    waiters: [],
    chatId,
    overPartialSnapshot: !!opts.overPartialSnapshot,
    anchorKey: opts.anchorKey ?? null,
    anchorOffsetPx: opts.anchorOffsetPx ?? null,
    armedAt: Date.now(),
    resolved: false,
    startKey: null,
    endKey: null,
    batchRows: 24,
    pumpScheduled: false,
  };
}

/** Drop any pending/active replay window — next render is full-DOM.
 *  Used by drill paths (targetMessageId): the target bubble must be
 *  queryable in the DOM immediately after the render. */
export function cancelWindowedReplay(why = 'jump'): void {
  dropWindow();
  const chat = getFocusedChatId();
  if (chat) noteMount(chat, why, project(getState(chat)).length);
}

/** A jump inside the chat already on screen: the next render must contain
 *  `key`. No-op when no window is held (everything is mounted). */
export function requireMounted(chatId: string, key: string): void {
  const w = replayWindow;
  if (w && w.chatId === chatId) w.includeKey = key;
}

/** True while the pump is still growing the rendered window. A PARKED
 *  window (bounded mount) is not active: nothing is being mounted, and
 *  edge pagination is free to ask for the next step. */
export function isBackfillActive(): boolean {
  return replayWindow !== null && !replayWindow.parked;
}

/** True when older rows of the chat on screen are held in memory but not
 *  mounted. While this holds, scrolling up is served from memory — never
 *  from the server (whose next page would be older than rows we hold). */
export function hasUnmountedHistory(): boolean {
  return replayWindow !== null && replayWindow.parked;
}

/** Mount the next step of older rows from memory. Returns false when
 *  there is nothing held back. Called by chat.ts's scroll-edge trigger. */
export function mountEarlierFromMemory(): boolean {
  const w = replayWindow;
  if (!w || !w.parked) return false;
  const specs = project(getState(w.chatId));
  const startIdx = specs.findIndex((s) => s.key === w.startKey);
  if (startIdx <= 0) { dropWindow(); noteMount(w.chatId, startIdx === 0 ? 'scrolled-to-top' : 'window-lost', specs.length); rerenderInto(w.chatId); return false; }
  w.targetMounted = (specs.length - startIdx) + MOUNT_STEP_ROWS;
  w.parked = false;
  schedulePump(w);
  return true;
}

/** Make sure the row keyed `key` is mounted (a jump to a cached message
 *  that sits above the mounted window). Resolves true once it is — at once
 *  when it already was, or when the whole buffer is mounted — and false
 *  when the buffer has no such row (the caller then asks the server). */
export function mountThroughKey(chatId: string, key: string): Promise<boolean> {
  const w = replayWindow;
  const specs = project(getState(chatId));
  const idx = specs.findIndex((s) => s.key === key);
  if (idx < 0) return Promise.resolve(false);
  if (!w || w.chatId !== chatId || !w.resolved) return Promise.resolve(true);
  // Unbounded window: the pump is on its way to mounting everything, as
  // before the bound existed — the caller's own lookup decides.
  if (!Number.isFinite(w.targetMounted)) return Promise.resolve(true);
  const startIdx = specs.findIndex((s) => s.key === w.startKey);
  if (startIdx >= 0 && idx >= startIdx && w.endKey === null) return Promise.resolve(true);
  const want = specs.length - Math.max(0, idx - MOUNT_JUMP_CONTEXT_ROWS);
  w.targetMounted = Math.max(w.targetMounted, want);
  w.parked = false;
  return new Promise<boolean>((resolve) => {
    w.waiters.push(() => resolve(true));
    schedulePump(w);
  });
}

/** Index of the oldest mounted message row the projection knows, or -1. */
function firstMountedIndex(el: HTMLElement, specs: BubbleSpec[]): number {
  const idxByKey = new Map<string, number>();
  specs.forEach((s, i) => idxByKey.set(s.key, i));
  for (const child of Array.from(el.children)) {
    const k = child.getAttribute('data-key');
    if (!k || !isDurableMessageKey(k)) continue;
    const i = idxByKey.get(k);
    if (i != null) return i;
  }
  return -1;
}

/** Resolve the window request against the live projection. Returns
 *  false when windowing shouldn't apply (small transcript, anchor
 *  missing, transcript already fully rendered in DOM). */
function resolveWindow(el: HTMLElement, w: ReplayWindowState, specs: BubbleSpec[]): boolean {
  const n = specs.length;
  if (n < WINDOW_MIN_TOTAL) { noteMount(w.chatId, 'short-chat', n); return false; }
  // If this chat's tail row is ALREADY in the DOM (boot snapshot restore
  // hydrated the full transcript, or a re-replay of a rendered chat),
  // windowing would REMOVE rows above the window only to re-add them —
  // strictly worse than a full reconcile that reuses every node.
  //
  // Only when the DOM really holds (nearly) all of it, though: a boot
  // snapshot is a PARTIAL render, and a local cache can hold thousands of
  // rows. Field 2026-10-16: snapshot had the tail, cache had 2,879 rows,
  // the bail rendered the ~535 missing bubbles in one 10.7 s block. When
  // most rows are missing, window anyway — a few tail nodes get re-made,
  // nothing blocks.
  //
  // Scoped to the boot first paint (w.overPartialSnapshot): elsewhere a
  // DOM that holds the tail can hold rows a window would wrongly drop —
  // a deep drill target spliced next to the tail, for one.
  const tailKey = specs[n - 1]?.key;
  let anchorIdx = w.anchorKey ? specs.findIndex((s) => s.key === w.anchorKey) : -1;
  const target = mountTarget(el, n, anchorIdx);
  w.targetMounted = target;
  // Opened at a message the buffer does not hold (the caller goes on to
  // fetch a window around it): start from the tail, bounded, rather than
  // mount the whole buffer first.
  if (w.forTarget && anchorIdx < 0 && Number.isFinite(target)) w.anchorKey = null;
  const whyNow = mountTargetWhy;
  let skipTailCheck = false;
  if (Number.isFinite(target) && w.overPartialSnapshot) {
    // Bounded mount at page load: the boot snapshot already put rows of
    // THIS chat on screen. Keep them rather than tear down and rebuild a
    // 30-row window: the window starts at the oldest mounted row and the
    // pump grows it to the target. The scroll position is being
    // established anyway, so this is also where a DOM holding MORE than
    // the target is cut back to it (a snapshot written before the bound
    // existed holds the whole cache).
    const f = firstMountedIndex(el, specs);
    if (f >= 0 && (anchorIdx < 0 || anchorIdx >= f)) {
      const start0 = Math.max(f, n - target);
      if (start0 <= 0) { noteMount(w.chatId, 'few-held-back', n); return false; }
      w.startKey = specs[start0].key;
      w.endKey = null;
      w.resolved = true;
      noteMount(w.chatId, 'bounded', n);
      if (n - start0 >= target) park(w, false); else schedulePump(w);
      return true;
    }
    skipTailCheck = true;   // nothing usable on screen → the standard window below
  }
  if (!skipTailCheck && tailKey && el.querySelector(`[data-key="${cssEscape(tailKey)}"]`)) {
    if (!w.overPartialSnapshot) { noteMount(w.chatId, 'already-on-screen', n); return false; }
    const present = el.querySelectorAll(':scope > [data-key]').length;
    if (present >= n * 0.9) { noteMount(w.chatId, Number.isFinite(target) ? 'already-on-screen' : whyNow, n); return false; }
  }
  let start: number;
  let end: number | null = null;
  if (w.anchorKey) {
    const a = anchorIdx;
    if (a < 0) { noteMount(w.chatId, 'unknown-position', n); return false; }  // unknown anchor → full render, restore falls back
    if (a >= n - (WINDOW_TAIL_ROWS + WINDOW_ANCHOR_ABOVE)) {
      // Anchor sits near the tail — one suffix window covers both.
      start = Math.max(0, Math.min(n - WINDOW_TAIL_ROWS, a - WINDOW_ANCHOR_ABOVE));
    } else {
      start = Math.max(0, a - WINDOW_ANCHOR_ABOVE);
      let e = Math.min(n - 1, a + WINDOW_ANCHOR_BELOW);
      // Close enough to the tail → take the suffix and skip the
      // downward-growth phase entirely.
      if (e >= n - 1 - WINDOW_MIN_REMAINDER) e = n - 1;
      end = e === n - 1 ? null : e;
    }
  } else {
    start = n - WINDOW_TAIL_ROWS;
  }
  if (start < WINDOW_MIN_REMAINDER) { noteMount(w.chatId, 'position-near-top', n); return false; }
  w.startKey = specs[start].key;
  w.endKey = end == null ? null : specs[end].key;
  w.resolved = true;
  noteMount(w.chatId, Number.isFinite(target) ? 'bounded' : whyNow, n);
  schedulePump(w);
  return true;
}

/** The slice of `specs` the active window covers, or null when the
 *  window is complete/ineligible and the caller should render full.
 *  Monotonic: the window only ever grows, so successive slices are
 *  supersets — reconcile never removes a previously rendered row. */
function windowSlice(el: HTMLElement, specs: BubbleSpec[]): BubbleSpec[] | null {
  const w = replayWindow;
  if (!w) return null;
  // A gap row means a drill spliced a disjoint range (#227) — windowed
  // slicing has no idea which side of the gap matters; bail to full.
  for (const s of specs) if (s.kind === 'gap') { noteMount(w.chatId, 'jump-splice', specs.length); return null; }
  if (!w.resolved && !resolveWindow(el, w, specs)) return null;
  let startIdx = specs.findIndex((s) => s.key === w.startKey);
  if (startIdx < 0 && w.parked) {
    // The parked window's oldest row left the projection (re-keyed,
    // deleted). Do not answer that by mounting the whole buffer: restart
    // from the oldest row still on screen.
    const f = firstMountedIndex(el, specs);
    if (f > 0) { w.startKey = specs[f].key; startIdx = f; }
  }
  if (startIdx < 0) { noteMount(w.chatId, 'window-lost', specs.length); return null; }   // wholesale replace — bail to full
  // A jump within this chat to a row above (or below) the window: grow the
  // window to hold it, in this render. Never shrinks.
  if (w.includeKey) {
    const i = specs.findIndex((s) => s.key === w.includeKey);
    w.includeKey = null;
    if (i >= 0) {
      if (i < startIdx) {
        startIdx = Math.max(0, i - MOUNT_JUMP_CONTEXT_ROWS);
        w.startKey = specs[startIdx].key;
        if (Number.isFinite(w.targetMounted)) w.targetMounted = Math.max(w.targetMounted, specs.length - startIdx);
      }
      if (w.endKey !== null) {
        const e = specs.findIndex((s) => s.key === w.endKey);
        if (e >= 0 && i > e) w.endKey = null;
      }
    }
  }
  if (w.endKey === null) {
    if (startIdx === 0) { noteMount(w.chatId, 'scrolled-to-top', specs.length); return null; }
    return specs.slice(startIdx);
  }
  let endIdx = -1;
  for (let i = startIdx; i < specs.length; i++) {
    if (specs[i].key === w.endKey) { endIdx = i; break; }
  }
  if (endIdx < 0) { noteMount(w.chatId, 'window-lost', specs.length); return null; }
  return specs.slice(startIdx, endIdx + 1);
}

/** CSS.escape with a node-safe fallback (unit tests run without DOM). */
function cssEscape(s: string): string {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, '\\$&');
}

/** The pump reached its target: hold the window where it is. */
function park(w: ReplayWindowState, recheckEdge = true): void {
  const el = getTranscriptEl();
  // The target is reached but the view sits at the top edge — a fast wheel
  // outran the step, or the reader went to the top while the open's own
  // mounting was still running (edge pagination is gated off during it).
  // At scrollTop 0 no further scroll event will ever come to ask for more,
  // so keep going. (Not from resolveWindow: there the open has not placed
  // the scroll position yet.)
  if (recheckEdge && el && el.scrollTop <= MOUNT_EARLIER_THRESHOLD_PX && Number.isFinite(w.targetMounted)) {
    w.targetMounted += MOUNT_STEP_ROWS;
    schedulePump(w);
    return;
  }
  w.parked = true;
  w.everParked = true;
  clearEdgeLoaderIfIdle();
  scheduleSnapshotPersist();
  settleWaiters(w);
}

/** One pump tick per painted frame: rAF → 0ms timer, with a backstop
 *  timer because rAF never fires on a hidden document (a backgrounded
 *  backfill must still complete, just unpaced). */
function schedulePump(w: ReplayWindowState): void {
  if (w.pumpScheduled) return;
  w.pumpScheduled = true;
  let fired = false;
  const fire = () => {
    if (fired) return;
    fired = true;
    w.pumpScheduled = false;
    pump(w);
  };
  const backstop = setTimeout(fire, 150);
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => { clearTimeout(backstop); setTimeout(fire, 0); });
  }
}

function pump(w: ReplayWindowState): void {
  // Identity + focus gates: a newer switch replaced the window, or focus
  // moved off this chat → this backfill is dead. No DOM was touched.
  if (replayWindow !== w || !w.resolved || w.parked) return;
  const focused = getFocusedChatId();
  if (focused && focused !== w.chatId) { dropWindow(); clearEdgeLoaderIfIdle(); return; }
  const el = getTranscriptEl();
  if (!el) { dropWindow(); return; }
  const specs = project(getState(w.chatId));
  const n = specs.length;
  const bailFull = (why = 'window-lost') => { dropWindow(); noteMount(w.chatId, why, n); clearEdgeLoaderIfIdle(); rerenderInto(w.chatId); };
  for (const s of specs) if (s.kind === 'gap') { bailFull('jump-splice'); return; }
  const startIdx = specs.findIndex((s) => s.key === w.startKey);
  if (startIdx < 0 || n === 0) { bailFull(); return; }
  // Keep scroll-edge pagination quiet while local rows are still
  // materializing — a scroll-to-top mid-backfill must grow the window
  // from the store, not fire a server ?before= fetch for rows we
  // already hold. Rolling: re-armed each tick, expires ~400ms after
  // the last batch.
  suppressServerLazyLoadFor(400);
  const t0 = performance.now();
  if (w.endKey !== null) {
    // Phase 1: grow DOWNWARD to the tail. Appends below the viewport
    // never move visible content — no compensation needed. (Only the
    // mid-history anchor window has this phase; the user is above, and
    // reaching the tail fast matters so live/inflight rows render.)
    let endIdx = -1;
    for (let i = startIdx; i < n; i++) {
      if (specs[i].key === w.endKey) { endIdx = i; break; }
    }
    if (endIdx < 0) { bailFull(); return; }
    const nextEnd = Math.min(n - 1, endIdx + w.batchRows);
    w.endKey = nextEnd >= n - 1 ? null : specs[nextEnd].key;
    reconcile(el, specs.slice(startIdx, nextEnd + 1), { batchBubbles: true });
  } else {
    // Phase 2: grow UPWARD, holding the reading position through each
    // prepend. Two anchor authorities:
    //   - Saved-anchor hold (mid-history restore, no user gesture since
    //     arming): re-seat the ORIGINAL saved anchor at its SAVED
    //     offset. Re-anchoring to the transient first-visible bubble
    //     instead would lock in whatever `content-visibility`
    //     placeholder drift accumulated since the last frame — and the
    //     gen bump inside restoreDomAnchor kills the switch-restore's
    //     own convergence loop, so nothing would ever correct back.
    //   - Relative hold (at-bottom windows, or after a user gesture):
    //     prependHistory's first-visible re-seat — the user's current
    //     position is the truth, saved coordinates are stale.
    // Bounded mount: stop at the target and hold there.
    if (n - startIdx >= w.targetMounted) { park(w); return; }
    const floor = Number.isFinite(w.targetMounted) ? Math.max(0, n - w.targetMounted) : 0;
    const newStart = Math.max(floor, startIdx - w.batchRows);
    w.startKey = specs[newStart].key;
    // (Only for the open itself: once the window has parked, any further
    // growth is the reader moving — by wheel, by ↑ highlight, by a jump —
    // and re-seating the anchor saved at the last visit would throw them
    // back to it.)
    const savedHold = w.anchorKey && typeof w.anchorOffsetPx === 'number'
      && !w.everParked
      && lastUserScrollGestureAt() < w.armedAt
      ? { key: w.anchorKey, offsetPx: w.anchorOffsetPx } : null;
    if (savedHold) {
      const beforeTop = el.scrollTop;
      const beforeH = el.scrollHeight;
      reconcile(el, specs.slice(newStart), { batchBubbles: true });
      if (!restoreDomAnchor(savedHold)) {
        // Anchor key vanished (should be impossible — the window always
        // contains it): scrollHeight-diff fallback, re-baselining the
        // settle compensator like prependHistory's fallback does.
        noteAbsoluteScrollSeat();
        el.scrollTop = beforeTop + (el.scrollHeight - beforeH);
      }
      scheduleSnapshotPersist();
    } else {
      prependHistory(
        () => reconcile(el, specs.slice(newStart), { batchBubbles: true }),
        { deferPersist: true },
      );
    }
    if (newStart === 0) {
      // Complete — steady-state full renders from here on. Clear any
      // stale edge spinner that got armed around the backfill (a legit
      // in-flight pagination keeps its own — the IfIdle guard).
      dropWindow();
      noteMount(w.chatId, Number.isFinite(w.targetMounted) ? 'scrolled-to-top' : mountTargetWhy, n);
      clearEdgeLoaderIfIdle();
      scheduleSnapshotPersist();
      return;
    }
    if (n - newStart >= w.targetMounted) { park(w); return; }
  }
  const took = performance.now() - t0;
  if (took > BACKFILL_BUDGET_MS) {
    w.batchRows = Math.max(BACKFILL_MIN_BATCH, Math.floor(w.batchRows / 2));
  } else if (took < BACKFILL_BUDGET_MS / 2) {
    w.batchRows = Math.min(BACKFILL_MAX_BATCH, Math.floor(w.batchRows * 1.5));
  }
  schedulePump(w);
}

// Re-export the public surface from neighboring modules so call sites
// only need to import from './transcript'.
export { project } from './projection.ts';
export { reconcile } from './reconciler.ts';
export * as store from './store.ts';
export type * from './types.ts';
