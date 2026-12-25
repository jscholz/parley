/**
 * @fileoverview Cursor-aware live dictation — streams STT into the
 * composer textarea while respecting the user's caret and edits.
 *
 * Used when the unified composer mic is in (call=true, autoSend=false):
 * a live stream that lands transcripts inline so the user can review,
 * edit, and manually send. Distinct from the auto-send path
 * (dictation.ts — silence/commit-phrase auto-dispatch as chat bubbles).
 *
 * ── The contract (2026-12-25) ─────────────────────────────────────────
 *
 * Every word lands where the caret was WHEN IT WAS SPOKEN. He talks and
 * types (or clicks) at once, without waiting for the words to appear: words
 * spoken before a caret move go to the old place even when their text
 * arrives (or is revised) after the move; words spoken after it go to the
 * new caret. Human edits are sacrosanct: voice never yanks the caret back,
 * and text the user edited is never rewritten.
 *
 * ── One clock, one list ───────────────────────────────────────────────
 *
 * The take has a clock: seconds of audio recorded since its first sample
 * (`provider.takeTime()` — for the local-first socket path, the capture
 * buffer's frame count: exact, local, and the clock the bridge puts each
 * word's time on). Every caret move — click, arrows, Home/End, typing or
 * pasting, a selection — is stamped with it. The stamps cut the take into
 * SEGMENTS, kept in one list in the order they were made; segment i owns
 * the words that STARTED in [its stamp, the next segment's stamp)
 * (dictationPlacement.placeWords). A segment is a span of the composer:
 *
 *     [anchor ········ live ········ end)
 *      settled text     words in flight (rewritten on every revision)
 *
 *   anchor   where the caret was at the stamp; the segment's text starts here
 *   live     end of its settled text (finals; text a user edit settled)
 *            — a settle drops later revisions of the words it showed: any
 *            word starting before the middle of the last of them
 *   end      end of its text; [live, end) is exactly `liveWritten`
 *   wordsEnd end of its last final's words (the join rule), or null
 *   selEnd   a selection the user made there: its first words replace it
 *
 * Each transcript (interim or final) is the provider's current hypothesis
 * of the words not yet final. It is split by the stamps and EVERY segment's
 * in-flight range is rewritten with its share (often empty), fitted where it
 * lands (dictationSplice.spliceLive: case, closing punctuation, spaces). A
 * final also settles what it wrote (live = end). So a revision that adds a
 * late word of an earlier segment rewrites that segment in place, a final
 * with fewer words than its interim shrinks it, and nothing is written twice.
 *
 * Every write goes through writeRange, which moves every OTHER segment's
 * positions (and fixes the user's caret) across it. Positions exactly at the
 * write are decided by the list's READING order (`reading`: segments in
 * composer order): one that reads after the writer moves past the new text,
 * one before stays. A caret move made at another segment's end reads after
 * it; one made at the start of a segment's text reads before it; one made at
 * an empty segment's place reads after it (it was made later). A caret moved
 * strictly INTO a segment's text settles that segment first (its words in
 * flight become settled; revisions of them are dropped), so a segment's
 * in-flight range never contains another segment — only settled text can.
 *
 * Without word times (a provider that has none, the Web Speech API, tests'
 * mocks) a phrase takes the stamp of the moment its first text appeared, so
 * the whole phrase stays with the segment it started in (the earlier
 * behaviour: revisions land at the anchor; speech after a move lands at the
 * move). Such providers stamp with an event counter instead of an audio
 * clock. Nothing else differs.
 *
 * ── User events ──────────────────────────────────────────────────────
 *
 *   • Caret move (selectionchange, or typing — the caret moved): stamped as a
 *     new segment at the caret. If the newest segment never got a word and
 *     its last move was less than MERGE_S ago (providers with no take
 *     clock: at any age), it moves there instead: a held arrow key or a typed
 *     word is one move, however long, and the words spoken during it go
 *     after it. A selection waiting for words is dropped by any later move or
 *     by typing over it. The caret then follows the new segment's words, as
 *     it would follow typing — unless the move is part of a tap that focused
 *     the composer (below).
 *   • Edit (input): diffed against what we last saw (util/textAnchor.diffEdit)
 *     and applied to every segment like a write. An edit INSIDE a segment's
 *     text settles that segment (its in-flight words are the user's now;
 *     their revisions are dropped) and keeps it out of two-pass; words it
 *     has not shown yet still arrive, after it. Any edit ends the join rule.
 *   • Focus (a tap): the caret is the user's — no programmatic caret moves
 *     until a later caret move (iOS WebKit holds the keyboard back while
 *     selection is set programmatically); the tap's own selectionchange
 *     (within TAP_GESTURE_MS) does not hand it back. Coming back to the
 *     WINDOW is not a tap (refocusIsWindowReturn).
 *   • A move or edit we were not told about (coalesced WebKit events, a
 *     transcript that beat its selectionchange) is caught up before every
 *     transcript, two-pass swap and clear (syncWithComposer): the value is
 *     diffed against what we last saw, so every write lands in its terms.
 *
 * ── Fitting, the join rule and two-pass (2026-12-17) ──────────────────
 *
 * The JOIN RULE: a final landing directly after the same segment's previous
 * final drops the "." between them when it came from a pause (pauseStopAt) —
 * only ever a "." this module wrote, so any user edit clears it.
 * UTTERANCE END (an empty final): the segment that took the last final gets
 * a trailing space unless whitespace already borders it.
 * TWO-PASS (finish()): the complete-take transcript replaces the live words.
 * With word times it is placed by the stamps into EVERY segment, also one
 * whose words never arrived live (he moved, spoke and pressed ■ at once): a
 * segment the user did not edit or move into gets its share in place (or
 * loses its live words when it has none); one he did keeps its text and gets
 * only the words it never showed, after it. After a chat switch the same
 * placement runs on the origin's draft (placeFinalInText). Without times,
 * only a take that is still one untouched segment the user did not type
 * around (as before). The local-first host's batch route (no word times) swaps its
 * transcript in only for such a passage (passageRange); otherwise the live
 * words stay and only the audio they do not cover is transcribed, landing
 * after the newest segment (tailPosition). A bridge that lost the take and
 * replays it gets every untouched timed segment cleared (clearPassage): the
 * replayed words find their stamps again.
 *
 * ── Diagnostic logging ───────────────────────────────────────────────
 *
 * Heavy per-event logging is gated behind `?dictate-debug=1` (URL) or
 * `localStorage.dictate_debug='1'`: every transcript, move and write prints
 * with the segments.
 */

import * as conn from './realtime.ts';
import * as dictationBinding from '../../dictationBinding.ts';
import { dictationVocabulary } from '../../composer.ts';
import { flashCorrections, refreshMuted, setMutedSource } from '../../composerQuotes.ts';
import { changedRanges } from '../../dictationDiff.ts';
import { pauseStopAt, spliceLive } from '../../dictationSplice.ts';
import { phrase, placeWords, usableWords } from '../../dictationPlacement.ts';
import { log, diag } from '../../util/log.ts';
import { diffEdit } from '../../util/textAnchor.ts';
import type { STTProvider, TimedText, TimedWord, TranscriptEvent, Unsubscribe } from '../shared/stt-provider.ts';

// ── Diagnostic flag ────────────────────────────────────────────────────

const dictateDebugOn = (() => {
  try {
    const qs = new URLSearchParams(location.search);
    if (qs.get('dictate-debug') === '1') return true;
    if (qs.get('debug') === '1') return true;
    if (qs.get('debug-relay') === '1') return true;
    if (localStorage.getItem('dictate_debug') === '1') return true;
    if (localStorage.getItem('parley_debug') === '1') return true;
    if (localStorage.getItem('dev_mode') === '1') return true;
  } catch { /* ignore */ }
  return false;
})();

/** Per-event diagnostic log. No-op unless the dictate-debug flag is on. */
function dlog(phase: string, info: Record<string, unknown> = {}): void {
  if (!dictateDebugOn) return;
  log(`[dictate] ${phase}`, JSON.stringify({
    segments: segments.map((s) => `${s.at.toFixed(2)}@${s.anchor}-${s.live}-${s.end}${s.touched ? '*' : ''}`).join(' '),
    ...info,
  }));
}

// ── State ──────────────────────────────────────────────────────────────

/** One caret's share of the take (see the header). */
interface Segment {
  /** Take time it begins (a caret move's stamp). */
  at: number;
  anchor: number;
  live: number;
  end: number;
  /** Exactly what we wrote at [live, end). */
  liveWritten: string;
  wordsEnd: number | null;
  selEnd: number | null;
  /** Words starting at or before this are no longer written here (the user
   *  edited or moved into them). */
  dropThrough: number;
  /** The same bound for the words now in flight, ready for a settle. */
  liveThrough: number;
  /** Edited by the user, moved into, or re-anchored: two-pass leaves it. */
  touched: boolean;
  /** It has held words this take. */
  wrote: boolean;
  /** Whitespace at the end of its text (after its last word). */
  trailing: number;
  /** Latest start of any word written here (what it has shown). */
  heard: number;
  /** Take time of the last caret move that made or moved it (MERGE_S). */
  movedAt: number;
}

/** A move this soon after the newest (still wordless) segment's stamp moves
 *  that segment rather than making another (seconds of take time). */
const MERGE_S = 0.3;
/** A selectionchange this soon after a tap's focus is part of that tap. */
const TAP_GESTURE_MS = 600;
/** When the user last tapped (focused) the composer, Date.now(); 0: never. */
let tappedAt = 0;

let active = false;
/** Following the user's edits and moves: from start() (the microphone may
 *  still be opening) to stop(). */
let tracking = false;
let composerInput: HTMLTextAreaElement | null = null;

/** In stamp order. */
let segments: Segment[] = [];
/** The same segments in composer order (ties at one position — see header). */
let reading: Segment[] = [];
/** The untimed clock: an event counter. */
let counter = 0;
/** An untimed phrase in flight: the stamp its words take. */
let hyp: { at: number } | null = null;
/** A timed phrase in flight: its first word's start (an untimed event in it
 *  is placed there, not by its arrival). */
let timedPhraseAt: number | null = null;
/** A transcript with word times arrived this take. */
let timedTake = false;
/** The user typed during this take (untimed two-pass keeps the live text). */
let typed = false;
/** The caret follows the newest segment's words. */
let follow = true;
/** The composer selection as we last saw or set it. */
let lastSel: [number, number] = [-1, -1];
/** The segment the last final went to (utterance end spaces it). */
let lastFinalSeg: Segment | null = null;
/** Most recent final's text (and first word time) — drops a re-sent final. */
let lastFinalText = '';
let lastFinalAt: number | null = null;

// The phrase in progress is drawn muted in the composer (composerQuotes.ts),
// as on the iPhone: the newest segment with words in flight.
setMutedSource(() => {
  if (!active) return null;
  for (let i = segments.length - 1; i >= 0; i--) {
    const s = segments[i];
    if (s.end > s.live) return [s.live, s.end];
  }
  return null;
});

/** Re-entrancy guard for our own writes. */
let updating = false;

let activeProvider: STTProvider | null = null;
let activeUnsubscribe: Unsubscribe | null = null;
let onStateChangeCb: ((opening: boolean, error?: string) => void) | null = null;

/** The chat this dictation session is BOUND to (captured at record
 *  start). Every transcript event is routed against it: same chat →
 *  splice into the visible textarea; different chat → the origin's
 *  persisted draft, and the visible textarea is not touched. See
 *  dictationBinding.ts. Survives stop() on purpose so a flushed straggler
 *  final is still routed. */
let originChatId: string | null = null;
let offOriginLogged = false;

/** Untimed only. After the user edits a phrase in flight (or stops), late
 *  refinements of it within ABANDON_SUPPRESS_MS whose first characters match
 *  it are dropped, while a genuinely new phrase passes. (Timed words need no
 *  such guess: their times say which segment they belong to.) */
let abandonedAt = 0;
let abandonedText = '';
const ABANDON_SUPPRESS_MS = 2500;
const ABANDON_PREFIX_MIN = 8;
/** Most recent untimed interim text (for the abandon check). */
let lastInterimText = '';

/** Snapshot of the textarea value after our last write / last processed
 *  user edit; the next edit is the diff against it. */
let observedValue = '';

/** finish() is waiting for the one-pass transcript. */
let finishing = false;

function vocabulary(): ReadonlySet<string> {
  try { return dictationVocabulary(); } catch { return new Set(); }
}

// ── Public API ─────────────────────────────────────────────────────────

export function setStateListener(cb: (opening: boolean, error?: string) => void): void {
  onStateChangeCb = cb;
}

export function isActive(): boolean {
  return active;
}

/** Two-pass: finish() is waiting for the bridge's one-pass transcript. */
export function isFinishing(): boolean {
  return finishing;
}

/** The chat this dictation is bound to (record-start capture), or null. */
export function originId(): string | null {
  return originChatId;
}

function notify(opening: boolean, error?: string): void {
  if (!onStateChangeCb) return;
  try { onStateChangeCb(opening, error); } catch { /* ignore */ }
}

/** Bind the composer textarea once on boot and wire the user-action
 *  listeners the state machine uses to see caret moves and edits. */
export function init(input: HTMLTextAreaElement | null): void {
  composerInput = input;
  if (!input) return;
  input.addEventListener('input', onUserInput);
  // selectionchange fires on document, not the element. We filter to the
  // composer's selection by checking activeElement at handler time.
  document.addEventListener('selectionchange', onUserSelectionChange);
  // A tap on the composer while dictating: the caret is the user's — see
  // onComposerFocus (iOS WebKit holds the keyboard while we set selection).
  input.addEventListener('focus', onComposerFocus);
  // Leaving the WINDOW (app switch, ⌘-Tab) blurs the composer without the
  // user leaving it; coming back fires 'focus' again. That is not a tap.
  input.addEventListener('blur', () => {
    const windowLeft = typeof document.hasFocus === 'function' && !document.hasFocus();
    refocusIsWindowReturn = windowLeft || document.activeElement === input;
  });
  if (dictateDebugOn) log('[dictate] debug logging enabled');
}

/** Open a stream-mode STT session and route the user's transcripts into the
 *  composer.
 *
 *  `initialCursor` should be the textarea selectionStart captured at the
 *  user's gesture site (mic-button pointerdown, hotkey handler) BEFORE
 *  focus shifted off the textarea; it is where the take's first segment
 *  begins. Null: the composer's selection now (a selection there is then
 *  replaced by the first words, as native dictation does).
 *
 *  `provider` defaults to the WebRTC implementation; tests inject mocks. */
export async function start(opts: {
  sessionId?: string | null;
  chatId?: string | null;
  /** The chat this dictation is BOUND to, captured at record start.
   *  Defaults to chatId. */
  originChatId?: string | null;
  initialCursor?: number | null;
  provider?: STTProvider;
} = {}): Promise<void> {
  if (active) {
    log('[dictate] start() while already active — no-op');
    return;
  }
  if (!composerInput) {
    diag('[dictate] start() called before init() bound the composer');
    throw new Error('dictate not initialized');
  }
  const provider: STTProvider = opts.provider ?? conn.defaultWebRTCSTTProvider;
  activeProvider = provider;
  resetTake();
  abandonedAt = 0;
  abandonedText = '';
  originChatId = opts.originChatId ?? opts.chatId ?? null;
  offOriginLogged = false;
  finishing = false;
  observedValue = composerInput.value;
  const len = composerInput.value.length;
  const selStart = composerInput.selectionStart ?? len;
  const selEnd = composerInput.selectionEnd ?? selStart;
  lastSel = [selStart, selEnd];
  const first = typeof opts.initialCursor === 'number'
    ? newSegment(timedClock() ? 0 : ++counter, Math.max(0, Math.min(opts.initialCursor, len)), null)
    : newSegment(timedClock() ? 0 : ++counter, selStart, selEnd > selStart ? selEnd : null);
  segments = [first];
  reading = [first];
  tracking = true;
  if (dictateDebugOn) log('[dictate] start at', first.anchor);

  // Subscribe BEFORE start() so we don't miss any opening events.
  activeUnsubscribe = provider.onTranscript(transcriptHandler);
  try {
    await provider.start({
      sessionId: opts.sessionId ?? null,
      chatId: opts.chatId ?? null,
    });
  } catch (e: any) {
    if (activeUnsubscribe) {
      try { activeUnsubscribe(); } catch { /* ignore */ }
    }
    activeUnsubscribe = null;
    activeProvider = null;
    tracking = false;
    resetTake();
    notify(false, e?.message || String(e));
    throw e;
  }
  active = true;
  notify(true);
}

/** Stop the STT session and unwind listener state. Idempotent and
 *  safe to call when not active. */
export async function stop(): Promise<void> {
  if (!active) {
    if (activeUnsubscribe) {
      try { activeUnsubscribe(); } catch { /* ignore */ }
      activeUnsubscribe = null;
    }
    activeProvider = null;
    tracking = false;
    return;
  }
  active = false;
  tracking = false;
  // A provider commonly flushes a final between the stop request and its
  // response; arm the abandon check against it (the subscription goes too).
  if (lastInterimText) {
    abandonedAt = Date.now();
    abandonedText = lastInterimText;
  }
  const provider = activeProvider;
  activeProvider = null;
  // Release the user-facing state SYNCHRONOUSLY — before awaiting the
  // provider's teardown — so late finals stop routing at once.
  if (activeUnsubscribe) {
    try { activeUnsubscribe(); } catch { /* ignore */ }
    activeUnsubscribe = null;
  }
  // The segments stay until the next start(): the host settles the take
  // after stop (passageRange / clearPassage for the batch route), as the
  // single passage did. originChatId stays too: a straggler final is still
  // routed by the binding.
  hyp = null;
  lastInterimText = '';
  refreshMuted();
  notify(false);
  try {
    if (provider) await provider.stop();
  } catch (e: any) {
    diag('[dictate] stop err', e?.message);
  }
}

/** Stop and DROP the words still in flight (the dictation row's ✕); settled
 *  ones stay. Late refinements of the dropped words are suppressed by stop(). */
export async function cancel(): Promise<void> {
  if (active && composerInput) {
    for (const s of segments) {
      if (s.end > s.live && composerInput.value.slice(s.live, s.end) === s.liveWritten) {
        writeRange(s.live, s.end, '', s);
        s.end = s.live;
        s.liveWritten = '';
      }
    }
    const newest = segments[segments.length - 1];
    if (follow && newest) setCursor(newest.end);
    refreshMuted();
  }
  await stop();
}

/** Two-pass stop (the dictation row's ■ / ↑ with dictationTwoPass on):
 *  the mic goes quiet, the provider is asked for the whole take transcribed
 *  in one pass, and that replaces the words this dictation wrote live — per
 *  segment when it carries word times (see the header). Then stops.
 *  Transcripts that arrive meanwhile still land. Resolves 'replaced' or
 *  'kept'. A stop() meanwhile (chat switch) abandons the swap. */
export async function finish(opts: { timeoutMs?: number } = {}): Promise<'replaced' | 'kept'> {
  if (!active || finishing) return 'kept';
  const provider = activeProvider;
  finishing = true;
  let result: string | TimedText | null = null;
  try {
    if (provider?.finish) result = await provider.finish(opts.timeoutMs ?? 12_000);
  } catch (e: any) {
    diag('[dictate] two-pass finish failed', e?.message);
    result = null;
  }
  finishing = false;
  const final: TimedText | null = typeof result === 'string' ? { text: result } : result;
  let outcome: 'replaced' | 'kept' = 'kept';
  if (active && final) outcome = replacePassage(final) ? 'replaced' : 'kept';
  log(`[dictate] two-pass ${outcome}${final === null ? ' (no one-pass transcript)' : ''}`
    + `${final?.words ? ` (timed, ${textSegments().length} segment(s))` : ''}`);
  await stop();
  return outcome;
}

/** Swap the live words for the complete-take transcript. False when nothing
 *  changed (the composer holds another chat, nothing to place, an empty
 *  transcript). */
function replacePassage(final: TimedText): boolean {
  if (!composerInput || !final.text.trim()) return false;
  if (!onOrigin()) return false;
  // An edit we were not told about first: the offsets below are in its terms.
  syncWithComposer();
  return placeFinal(final, true);
}

/** Place the complete-take transcript (see finish()). With word times, by
 *  the stamps, into EVERY segment — one that never got its words live too
 *  (he moved, spoke and pressed ■ before they arrived): an untouched segment
 *  is rewritten with its share (emptied when it has none); one he edited or
 *  moved into keeps its text and gets only the words it never showed, after
 *  it. Without word times: only a take that is one untouched segment he did
 *  not type around. */
function placeFinal(final: TimedText, flash: boolean): boolean {
  if (!composerInput) return false;
  const words = usableWords(final.words);
  let changed = false;
  const flashes: Array<{ s: Segment; ranges: Array<{ start: number; end: number }> }> = [];
  let caret = composerInput.selectionStart ?? composerInput.value.length;
  const replace = (s: Segment, text: string) => {
    const value = composerInput!.value;
    const start = s.anchor;
    const stop = Math.max(start, s.end - s.trailing);
    // No words of the final here: its live words go, with their spaces.
    const end = text ? stop : s.end;
    if (!text && end === start) return;
    const fit = text ? spliceLive(text, value.slice(0, start), value.slice(end), vocabulary()) : { insert: '', wordsEnd: 0 };
    if (text && stop > start) flashes.push({ s, ranges: changedRanges(value.slice(start, stop), fit.insert) });
    // The caret: one before stays; one at or inside goes to the end of the
    // new words; one after moves with the text.
    caret = caret < start || (caret === start && stop > start) ? caret
      : caret <= end ? start + fit.wordsEnd : caret + fit.insert.length - (end - start);
    writeRange(start, end, fit.insert, s);
    s.end = start + fit.insert.length + (s.end - end);
    s.live = s.end;
    s.liveWritten = '';
    s.wordsEnd = null;
    if (fit.insert) s.wrote = true;
    noteTrailing(s);
    changed = true;
  };
  if (words) {
    const parts = placeWords(words, segments.map((x) => x.at));
    segments.forEach((s, i) => {
      if (replaceable(s)) { replace(s, phrase(parts[i])); return; }
      const unseen = parts[i].filter((w) => w[1] > s.heard);
      if (!unseen.length) return;
      const before = caret;
      const len = composerInput!.value.length;
      const end = s.end;
      writeLive(s, phrase(unseen), true, -Infinity);
      if (before >= end) caret = before + composerInput!.value.length - len;
      changed = true;
    });
  } else if (segments.length === 1 && replaceable(segments[0]) && !typed && segments[0].wrote) {
    replace(segments[0], final.text);
  }
  if (!changed) return false;
  if (flash && flashes.length) {
    // Offsets now, after every write; in composer order.
    const ranges = flashes.flatMap(({ s, ranges: rs }) => rs.map((c) => ({ start: s.anchor + c.start, end: s.anchor + c.end })))
      .sort((a, b) => a.start - b.start);
    flashCorrections(ranges);
  }
  const newest = segments[segments.length - 1];
  setCursor(Math.min(follow && newest ? newest.end - newest.trailing : caret, composerInput.value.length));
  refreshMuted();
  return true;
}

/** A plain text standing in for the composer (placeFinalInText). */
class TextBuffer {
  value: string;
  selectionStart = 0;
  selectionEnd = 0;
  constructor(value: string) { this.value = value; }
  setRangeText(text: string, start: number, end: number) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
  }
  setSelectionRange(a: number, b: number) { this.selectionStart = a; this.selectionEnd = b; }
  dispatchEvent() { return true; }
}

/** The complete-take transcript placed by its word times into `text` — the
 *  origin's draft after a chat switch (the dictation's segments describe
 *  it). Null without word times or when nothing changed. */
export function placeFinalInText(text: string, final: TimedText): string | null {
  if (!usableWords(final.words) || !final.text.trim()) return null;
  const real = composerInput;
  const realObserved = observedValue;
  const realSel = lastSel;
  const buffer = new TextBuffer(text);
  composerInput = buffer as unknown as HTMLTextAreaElement;
  try {
    return placeFinal(final, false) ? buffer.value : null;
  } finally {
    composerInput = real;
    observedValue = realObserved;
    lastSel = realSel;
  }
}

/** Segments holding words now. */
function textSegments(): Segment[] {
  return segments.filter((s) => s.wrote && s.end > s.anchor);
}

/** This dictation's words as [start, end) while they are ONE untouched
 *  passage — one segment holds words, it is the newest (no caret move came
 *  after it), and the user typed nothing during the take — whichever chat is
 *  on screen now (a chat switch saved that text as the origin's draft). The
 *  host then swaps an untimed transcript (the batch route) in for it. Null
 *  otherwise: the live words stay. */
export function passageRange(): { start: number; end: number } | null {
  const held = textSegments();
  const s = held[0];
  if (held.length !== 1 || s !== segments[segments.length - 1] || !replaceable(s) || typed) return null;
  // Not read from the composer: after a chat switch it holds another chat.
  return { start: s.anchor, end: s.end - s.trailing };
}

/** Where speech after the live words belongs when they stay: the end of the
 *  newest segment (where the caret last went). Null with no take. */
export function tailPosition(): number | null {
  const s = segments[segments.length - 1];
  return s ? s.end : null;
}

/** Take the live words out of the origin's composer. Two callers
 *  (local-first, 2026-12-24): the batch route, which then lands its
 *  transcript where they began — only for one untouched passage
 *  (passageRange); and a bridge that lost the take and replays it, whose
 *  words rebuild them — with word times every untouched segment can go (each
 *  keeps its stamp, so the replayed words find their carets again; typing
 *  elsewhere does not matter). Returns where the first of them began, or null
 *  (nothing removed). */
export function clearPassage(): number | null {
  if (!composerInput || !onOrigin()) return null;
  syncWithComposer();
  const held = textSegments();
  if (!held.length || held.some((s) => !replaceable(s))) return null;
  if (passageRange() === null && !timedTake) return null;
  const first = held[0];
  for (const s of held) {
    writeRange(s.anchor, s.end, '', s);
    s.live = s.end = s.anchor;
    s.trailing = 0;
  }
  for (const s of segments) {
    s.liveWritten = '';
    s.wordsEnd = null;
    s.wrote = false;
    s.dropThrough = s.liveThrough = -Infinity;
  }
  hyp = null;
  lastFinalSeg = null;
  lastFinalText = '';
  lastFinalAt = null;
  if (active && follow) setCursor(segments[segments.length - 1].end);
  refreshMuted();
  return first.anchor;
}

// ── STT transcript routing ─────────────────────────────────────────────

function transcriptHandler(ev: TranscriptEvent): void {
  if (ev.role !== 'user') return;
  const trimmed = ev.text.trim();
  // OFF-ORIGIN GUARD, before any state-machine work: a position has no
  // meaning once the composer holds a different conversation's text.
  if (dictationBinding.routeDictation({
    focusedId: dictationBinding.captureOrigin(),
    originChatId,
  }) === 'draft') {
    if (!offOriginLogged) {
      offOriginLogged = true;
      log(`[dictate] focus left ${originChatId?.slice(-12)} — transcripts now go to its draft`);
    }
    // Only finalized words are worth persisting.
    if (ev.is_final && trimmed) {
      dictationBinding.deliver(trimmed, { originChatId, separator: ' ', quiet: true });
    }
    // The segments describe the ORIGIN's text (now its draft): leave them be —
    // the host settles the take against them (passageRange) — and write
    // nothing into this composer.
    return;
  }
  offOriginLogged = false;
  if (!composerInput || !segments.length) return;
  syncWithComposer();
  if (ev.is_final && !trimmed) { utteranceEnd(); return; }
  if (!trimmed) return;
  const timed = usableWords(ev.words);
  dlog(ev.is_final ? 'final<-' : 'interim<-', { text: trimmed.slice(0, 80), timed: !!timed });
  if (timed) {
    timedTake = true;
    if (ev.is_final && trimmed === lastFinalText && timed[0][1] === lastFinalAt) {
      dlog('final drop (duplicate)');
      return;
    }
    apply(timed, ev.is_final);
    timedPhraseAt = ev.is_final ? null : timed[0][1];
  } else {
    if (isLateEventFromAbandoned(trimmed)) { dlog('drop (abandoned phrase)'); return; }
    if (ev.is_final && trimmed === lastFinalText) { dlog('final drop (duplicate)'); return; }
    const text = stripCommittedPrefix(trimmed);
    if (!text) return;
    // A phrase the user settled (edited, moved into) that is still talking
    // past the abandon check is a new phrase.
    if (hyp && segmentAt(hyp.at).dropThrough >= hyp.at) hyp = null;
    // An untimed event in a phrase that began timed (one event's words were
    // missing or malformed) keeps the phrase where it began.
    if (!hyp) hyp = { at: timedPhraseAt ?? clockNow() };
    apply([[text, hyp.at, hyp.at]], ev.is_final);
    lastInterimText = ev.is_final ? '' : trimmed;
  }
  if (ev.is_final) {
    timedPhraseAt = null;
    lastFinalText = trimmed;
    lastFinalAt = timed ? timed[0][1] : null;
    hyp = null;
  }
}

/** The segment whose stamp range holds `t`. */
function segmentAt(t: number): Segment {
  let i = segments.length - 1;
  while (i > 0 && t < segments[i].at) i--;
  return segments[i];
}

/** Write the current hypothesis: every segment's in-flight range becomes its
 *  share of `words` (a final settles it). */
function apply(words: readonly TimedWord[], final: boolean): void {
  const parts = placeWords(words, segments.map((s) => s.at));
  segments.forEach((s, i) => {
    const mine = parts[i].filter((w) => w[1] > s.dropThrough);
    const text = phrase(mine);
    if (!text && s.end === s.live) return;
    // Through what its words in flight reach, for a settle: the middle of
    // the last of them — a revision of it starts before (dropped), a word
    // after it starts after (kept), even when the provider pulls that
    // word's end back in (finding 10 of the second review).
    const last = mine[mine.length - 1];
    const through = last ? (last[1] + last[2]) / 2 : -Infinity;
    if (last) s.heard = Math.max(s.heard, ...mine.map((w) => w[1]));
    writeLive(s, text, final, through);
  });
  refreshMuted();
  dlog(final ? 'final->' : 'interim->');
}

/** Rewrite segment `s`'s in-flight range with `text` (fitted); a final
 *  settles it. The caret follows the newest segment's words. */
function writeLive(s: Segment, text: string, final: boolean, through: number): void {
  if (!composerInput) return;
  if (text && !s.wrote) focusComposer();
  if (text && s.selEnd !== null) {
    // The user selected text here: the first words replace it.
    const selEnd = s.selEnd;
    s.selEnd = null;
    if (s.end === s.anchor && selEnd > s.anchor && selEnd <= composerInput.value.length) writeRange(s.anchor, selEnd, '', s);
  }
  if (final && text) {
    // The join rule: a "." the previous final of this segment ended on,
    // directly before this one, goes when it came from a pause.
    const dot = pauseStopAt(composerInput.value, s.wordsEnd, s.live, text);
    if (dot >= 0) {
      writeRange(dot, dot + 1, '', s);
      if (dot < s.anchor) s.anchor -= 1;
      s.live -= 1;
      s.end -= 1;
      if (s.wordsEnd !== null && dot < s.wordsEnd) s.wordsEnd -= 1;
      dlog('join: pause full stop dropped', { at: dot });
    }
  }
  const value = composerInput.value;
  const fit = spliceLive(text, value.slice(0, s.live), value.slice(s.end), vocabulary());
  writeRange(s.live, s.end, fit.insert, s);
  s.end = s.live + fit.insert.length;
  if (fit.insert) s.wrote = true;
  if (final) {
    if (fit.insert) {
      s.wordsEnd = s.live + fit.wordsEnd;
      lastFinalSeg = s;
    }
    s.live = s.end;
    s.liveWritten = '';
    s.liveThrough = -Infinity;
  } else {
    s.liveWritten = fit.insert;
    s.liveThrough = fit.insert ? through : -Infinity;
  }
  noteTrailing(s);
  if (follow && s === segments[segments.length - 1]) setCursor(s.end);
}

function noteTrailing(s: Segment): void {
  if (!composerInput) return;
  const text = composerInput.value.slice(s.anchor, s.end);
  s.trailing = text.length - text.trimEnd().length;
}

/** Deepgram's UtteranceEnd (an empty final): the speaker stopped. The
 *  segment that took the last final gets a trailing space, so the next word
 *  spoken or typed there is not glued on. */
function utteranceEnd(): void {
  hyp = null;
  lastFinalText = '';
  lastFinalAt = null;
  const s = lastFinalSeg;
  lastFinalSeg = null;
  if (!s || !composerInput || s.end !== s.live || s.end <= s.anchor) return;
  const tail = composerInput.value.charAt(s.end - 1);
  const next = composerInput.value.charAt(s.end);
  if (!(next && /\s/.test(next)) && !/\s/.test(tail)) {
    writeRange(s.end, s.end, ' ', s);
    s.end += 1;
    s.live = s.end;
    noteTrailing(s);
  }
  if (follow && s === segments[segments.length - 1]) setCursor(s.end);
  dlog('utterance-end');
}

/** If `text` starts with the previous final's text, strip that overlap
 *  (untimed only: a provider re-sending finalized words in an interim). */
function stripCommittedPrefix(text: string): string {
  if (!lastFinalText) return text;
  if (text.toLowerCase().startsWith(lastFinalText.toLowerCase())) {
    return text.slice(lastFinalText.length).replace(/^[\s.,!?]+/, '');
  }
  return text;
}

function isLateEventFromAbandoned(text: string): boolean {
  if (!abandonedAt) return false;
  if (Date.now() - abandonedAt > ABANDON_SUPPRESS_MS) {
    abandonedAt = 0;
    abandonedText = '';
    return false;
  }
  if (!abandonedText) return false;
  const t = (text || '').trim();
  if (!t) return false;
  const min = Math.min(ABANDON_PREFIX_MIN, abandonedText.length, t.length);
  if (min < 3) return false;
  return abandonedText.slice(0, min).toLowerCase() === t.slice(0, min).toLowerCase();
}

// ── Segments ───────────────────────────────────────────────────────────

function newSegment(at: number, anchor: number, selEnd: number | null): Segment {
  return {
    at, anchor, live: anchor, end: anchor, liveWritten: '', wordsEnd: null, selEnd,
    dropThrough: -Infinity, liveThrough: -Infinity, touched: false, wrote: false, trailing: 0,
    heard: -Infinity, movedAt: at,
  };
}

function resetTake(): void {
  segments = [];
  reading = [];
  counter = 0;
  hyp = null;
  timedTake = false;
  typed = false;
  follow = true;
  lastFinalSeg = null;
  lastFinalText = '';
  lastFinalAt = null;
  lastInterimText = '';
  timedPhraseAt = null;
  lastClock = -Infinity;
  tappedAt = 0;
  refreshMuted();
}

function timedClock(): boolean {
  return typeof activeProvider?.takeTime === 'function';
}

/** Now, on the take's clock (untimed providers: an event counter). Strictly
 *  increasing: the buffer clock steps in 20 ms frames, and a stamp must never
 *  tie with the one before it (a phrase stamped, then a move in the same
 *  frame, would otherwise move the phrase). */
let lastClock = -Infinity;
function clockNow(): number {
  let t = ++counter;
  if (timedClock()) {
    const audio = activeProvider!.takeTime!();
    if (Number.isFinite(audio)) t = audio;
  }
  lastClock = Math.max(t, lastClock + 1e-6);
  return lastClock;
}

/** Put `s` in reading order at its anchor: after segments that start
 *  earlier and after empty ones already there; before those whose text
 *  starts at or after it. */
function placeInReading(s: Segment): void {
  const i = reading.indexOf(s);
  if (i >= 0) reading.splice(i, 1);
  const at = reading.findIndex((o) => o.anchor > s.anchor || (o.anchor === s.anchor && o.end > o.anchor));
  reading.splice(at < 0 ? reading.length : at, 0, s);
}

/** Its in-flight words become settled: no longer rewritten; their revisions
 *  are dropped (words not shown yet still arrive, after them). `edited`: the
 *  user changed its text — two-pass leaves it alone. */
function settle(s: Segment, edited: boolean): void {
  if (s.end > s.live) s.dropThrough = Math.max(s.dropThrough, s.liveThrough);
  s.live = s.end;
  s.liveWritten = '';
  s.liveThrough = -Infinity;
  if (edited) s.touched = true;
}

/** Another segment's words sit inside this one's text (a caret moved into
 *  it): rewriting or clearing it whole would take them too. */
function hostsOther(s: Segment): boolean {
  return segments.some((o) => o !== s && o.end > o.anchor && s.anchor < o.anchor && o.end < s.end);
}

/** Its words may be swapped or taken out whole (two-pass, clearPassage). */
function replaceable(s: Segment): boolean {
  return !s.touched && !hostsOther(s);
}

/** A caret move at [start, end): stamp a segment there (see the header). */
function recordMove(start: number, end: number): void {
  const t = clockNow();
  const selEnd = end > start ? end : null;
  for (const s of segments) {
    if (s.anchor < start && start < s.end) settle(s, false);
    // A selection made earlier is no longer his selection: nothing replaces it.
    s.selEnd = null;
  }
  // The caret follows the new segment's words — unless this move is the tap
  // that just focused the composer (iOS WebKit: see onComposerFocus).
  follow = Date.now() - tappedAt > TAP_GESTURE_MS;
  const newest = segments[segments.length - 1];
  // Measured from the PREVIOUS move: a word typed or an arrow key held for
  // longer than MERGE_S is still one move.
  if (newest && !newest.wrote && newest.end === newest.anchor && (!timedClock() || t - newest.movedAt < MERGE_S)) {
    newest.anchor = newest.live = newest.end = start;
    newest.selEnd = selEnd;
    newest.movedAt = t;
    placeInReading(newest);
    dlog('move (merged)', { start, end });
    return;
  }
  const s = newSegment(t, start, selEnd);
  segments.push(s);
  placeInReading(s);
  dlog('move', { start, end, at: t });
}

// ── Textarea writes (with re-entrancy guard) ──────────────────────────

/** Replace [start, end) with `text` for segment `owner` (whose own positions
 *  the caller sets), moving every other segment's positions and the user's
 *  selection across it. */
function writeRange(start: number, end: number, text: string, owner: Segment): void {
  if (!composerInput) return;
  const L = text.length;
  const delta = L - (end - start);
  const newEnd = start + L;
  const rank = reading.indexOf(owner);
  const after = (o: Segment) => reading.indexOf(o) > rank;
  const newest = segments[segments.length - 1];
  updating = true;
  try {
    const selStart = composerInput.selectionStart ?? 0;
    const selEnd = composerInput.selectionEnd ?? selStart;
    // setRangeText does not dispatch input; we do, so the OTHER listeners
    // (autoResize, send-button state) react. Our own sees `updating`.
    composerInput.setRangeText(text, start, end, 'preserve');
    // 'preserve' turns a caret inside or at the end of the replaced range
    // into a SELECTION of the new text; a phrase was left selected and the
    // next keystroke replaced it. Put the selection back ourselves: points
    // before stay, points after shift, points inside follow the new end. A
    // caret (or a selection's start) exactly at an insertion point stays —
    // unless it is the newest segment's (its caret, or the selection it was
    // made with) and that segment reads after the writer.
    const tie = !!newest && newest !== owner && newest.anchor === selStart && newest.end === selStart
      && (selStart === selEnd || newest.selEnd === selEnd) && after(newest);
    const fix = (p: number) => (p < start ? p
      : p > end ? p + delta
      : start < p && p < end ? Math.min(p, newEnd)
      : start === end ? (tie ? p + L : p)
      : p === start ? p : p + delta);
    const wantStart = fix(selStart);
    const wantEnd = selStart === selEnd ? wantStart : fix(selEnd);
    if (composerInput.selectionStart !== wantStart || composerInput.selectionEnd !== wantEnd) {
      composerInput.setSelectionRange(wantStart, wantEnd);
    }
    composerInput.dispatchEvent(new Event('input', { bubbles: true }));
  } finally {
    updating = false;
  }
  for (const o of segments) {
    if (o === owner) continue;
    // Our write took some of its text (a replaced selection): it is the user's.
    if (end > start && Math.max(start, o.anchor) < Math.min(end, o.end)) settle(o, true);
    const ahead = after(o);
    const move = (p: number) => (p < start ? p
      : p > end ? p + delta
      : start < p && p < end ? newEnd
      : start === end ? (ahead ? p + L : p)
      : p === start ? p : p + delta);
    o.anchor = move(o.anchor);
    o.live = move(o.live);
    o.end = move(o.end);
    if (o.wordsEnd !== null) o.wordsEnd = move(o.wordsEnd);
    if (o.selEnd !== null) o.selEnd = move(o.selEnd);
  }
  observedValue = composerInput.value;
  lastSel = [composerInput.selectionStart ?? 0, composerInput.selectionEnd ?? 0];
}

function setCursor(pos: number): void {
  if (!composerInput) return;
  if (dictateDebugOn) log('[dictate] setCursor', pos);
  updating = true;
  try {
    composerInput.setSelectionRange(pos, pos);
  } finally {
    updating = false;
  }
  lastSel = [pos, pos];
}

/** Bring the caret into view as the first words of a segment stream in.
 *  Not on the iPhone shell (.capacitor-app): focusing pops the keyboard. */
function focusComposer(): void {
  if (!composerInput) return;
  const isCap = typeof document !== 'undefined' && document.documentElement.classList.contains('capacitor-app');
  if (isCap || document.activeElement === composerInput) return;
  updating = true;
  try { (composerInput as any).focus({ preventScroll: true }); } catch { /* no focus options */ } finally { updating = false; }
}

// ── User events — typing, paste, cursor moves ─────────────────────────

/** Catch up with an edit or move the events have not told us about yet. */
function syncWithComposer(): void {
  if (!composerInput || updating || !segments.length || !onOrigin()) return;
  // Also after stop(): the host may still swap or clear the words.
  if (composerInput.value !== observedValue) userEdited();
  if (tracking) noteSelection();
}

/** The user's selection, if it moved since we last saw it, is a caret move. */
function noteSelection(): void {
  if (!composerInput || document.activeElement !== composerInput) return;
  const start = composerInput.selectionStart ?? 0;
  const end = composerInput.selectionEnd ?? start;
  if (start === lastSel[0] && end === lastSel[1]) return;
  lastSel = [start, end];
  recordMove(start, end);
}

/** Apply the user's edit (observed value → live value) to every segment. */
function userEdited(): void {
  if (!composerInput) return;
  const edit = diffEdit(observedValue, composerInput.value);
  if (!edit) { observedValue = composerInput.value; return; }
  // An insertion diffEdit cannot place (typing " " before " red" reads as
  // after its space): where the caret now ends it, if that reads the same.
  const caret = composerInput.selectionStart ?? -1;
  if (edit.removedLen === 0 && caret === composerInput.selectionEnd) {
    const at = caret - edit.insertedLen;
    if (at >= 0 && at < edit.start && observedValue.slice(0, at) + composerInput.value.slice(at, caret) + observedValue.slice(at) === composerInput.value) {
      edit.start = at;
    }
  }
  observedValue = composerInput.value;
  typed = true;
  // Never a typed full stop for the join rule.
  for (const o of segments) o.wordsEnd = null;
  const s0 = edit.start;
  const e0 = s0 + edit.removedLen;
  const L = edit.insertedLen;
  const delta = L - edit.removedLen;
  for (const o of segments) {
    const inside = edit.removedLen > 0
      ? Math.max(s0, o.anchor) < Math.min(e0, o.end)
      : o.anchor < s0 && s0 < o.end;
    if (inside) {
      if (o.end > o.live && lastInterimText) {
        abandonedAt = Date.now();
        abandonedText = lastInterimText;
      }
      settle(o, true);
      diag('[dictate] user edited inside a dictated phrase — its words there are theirs now');
    }
    // Typed at the start of a segment's text: before it. At its end, or
    // where an empty one waits: after it (its words were spoken first).
    const textStart = !inside && o.end > o.anchor ? o.anchor : -1;
    const move = (p: number) => (p < s0 ? p
      : p > e0 ? p + delta
      : s0 < p && p < e0 ? s0 + L
      : s0 === e0 ? (p === textStart ? p + L : p)
      : p === s0 ? p : p + delta);
    // He typed or pasted over (or into) a selection waiting for words: it is
    // no longer there to replace.
    if (o.selEnd !== null && s0 <= o.selEnd && e0 >= o.anchor) o.selEnd = null;
    o.anchor = move(o.anchor);
    o.live = move(o.live);
    o.end = move(o.end);
    if (o.selEnd !== null) o.selEnd = move(o.selEnd);
  }
  dlog('user edit', { edit: JSON.stringify(edit) });
}

/** The composer holds the origin chat (not another chat's text). */
function onOrigin(): boolean {
  return dictationBinding.routeDictation({ focusedId: dictationBinding.captureOrigin(), originChatId }) !== 'draft';
}

function onUserInput(_ev: Event): void {
  if (updating || !tracking || !composerInput || !onOrigin()) return;
  // Any edit: two-pass without word times keeps the live text, and the join
  // rule never touches a full stop near typed text.
  typed = true;
  for (const s of segments) s.wordsEnd = null;
  if (composerInput.value !== observedValue) userEdited();
  // Typing moved the caret: words spoken from now on go after what was typed.
  noteSelection();
}

/** Set when the composer lost focus because the window did. The focus event
 *  on return is the window coming back, not a tap: the caret has not moved
 *  and keeps following the speech. A real click on return moves the
 *  selection and is handled by onUserSelectionChange. */
let refocusIsWindowReturn = false;

function onComposerFocus(_ev: Event): void {
  if (refocusIsWindowReturn) { refocusIsWindowReturn = false; return; }
  if (updating || !active) return;
  // A tap: the caret is the user's. Stop setting the selection until they
  // move it, so iOS WebKit can present the keyboard (it holds it back while
  // the selection is set programmatically — a ~7 s stall, 2026-05).
  if (follow) diag('[dictate] composer tapped — the caret is the user\'s until it moves again');
  follow = false;
  tappedAt = Date.now();
}

function onUserSelectionChange(_ev?: Event): void {
  if (updating || !tracking || !composerInput || !onOrigin()) return;
  // Only the composer's selection. Cursor moves in chat bubbles, settings,
  // etc. don't affect dictation.
  if (document.activeElement !== composerInput) return;
  // An edit we were not told about comes first: the move is in its coordinates.
  if (composerInput.value !== observedValue) userEdited();
  noteSelection();
}
