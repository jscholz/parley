/**
 * @fileoverview Render batching for high-frequency server events.
 *
 * A streaming reply delivers ~30 chunks a second, and each chunk used to
 * run the transcript's reconcile pass immediately — two or three passes
 * per chunk, since one envelope makes several store changes. The screen
 * only paints once per frame, so everything past the first pass in a
 * frame was work nobody could see, done on the thread the keyboard is
 * waiting for.
 *
 * Rule:
 *   - a BATCHED event (reply_delta, status, typing — proxyClient decides)
 *     runs inside batchLiveRender(): store changes it makes mark the chat
 *     dirty and ONE pass runs on the next animation frame;
 *   - every other path renders synchronously as before, and an unbatched
 *     server event first flushes anything pending — because handlers like
 *     reply_final read the finished bubble's text off the DOM (it feeds
 *     speech playback), and navigation restores scroll against the DOM on
 *     the line after it changes the store.
 *
 * So batching can only delay a stream chunk's paint by up to one frame;
 * it can never hand stale DOM to code that reads it.
 *
 * A leaf module (no imports) so proxyClient can use it without pulling
 * the transcript renderer into its import graph.
 */

let depth = 0;
let flusher: (() => void) | null = null;

/** Run `fn` with transcript renders coalesced to the next frame. */
export function batchLiveRender<T>(fn: () => T): T {
  depth++;
  try { return fn(); } finally { depth--; }
}

export function isBatchingLiveRender(): boolean { return depth > 0; }

/** transcript/index.ts registers how to render what is pending. */
export function registerRenderFlusher(fn: (() => void) | null): void { flusher = fn; }

/** Render anything a batched event left pending, now. Cheap no-op when
 *  nothing is pending. */
export function flushPendingRender(): void { flusher?.(); }
