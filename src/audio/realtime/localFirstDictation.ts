/**
 * @fileoverview Local-first live dictation for the web (2026-12-24, the
 * iPhone's design): an `STTProvider` whose recording never waits for the
 * network, so a weak or late connection cannot lose a word.
 *
 *   capture  (shared/dictationCapture.ts)  the microphone through the shared
 *            capture owner, tapped by an AudioWorklet from the first sample
 *   buffer   (shared/dictationBuffer.ts)   20 ms frames of 16 kHz PCM16 with
 *            absolute sequence numbers — the whole take, in memory
 *   link     (realtime/dictationLink.ts)   drains the buffer to the bridge
 *            over /api/rtc/dictation, in order, with acks, resuming across
 *            sockets; live words come back when the link allows
 *
 * start() resolves when the microphone is delivering audio — the host then
 * plays the start chime and shows the moving waveform — while the link
 * connects in parallel. finish() returns the bridge's transcript of the
 * COMPLETE take (dictate.ts swaps it in for the live words), or null when
 * the socket cannot deliver; `outcome()` then says why, and `recording()`
 * hands the complete take to the batch route (memoOutbox, durable).
 */
import type { STTProvider, TranscriptEvent, Unsubscribe } from '../shared/stt-provider.ts';
import { DictationBuffer, FRAME_MS } from '../shared/dictationBuffer.ts';
import { PcmFramer } from '../shared/dictationPcm.ts';
import { openDictationCapture, prepareDictationContext, type DictationCapture } from '../shared/dictationCapture.ts';
import { DictationLink, openBrowserSocket, type FinishMiss, type LinkState, type LinkTiming, type OpenSocket } from './dictationLink.ts';
import { log, diag } from '../../util/log.ts';
import * as settings from '../../settings.ts';

/** The memo route's upload ceiling (memoOutbox MEMO_MAX_BYTES): a longer take
 *  is sent at 8 kHz rather than refused. */
const BATCH_MAX_BYTES = 24 * 1024 * 1024;
/** start() resolves on the first audio, or after this if the graph is slow
 *  to deliver (the recording is running either way). */
const FIRST_AUDIO_WAIT_MS = 1500;

export type LocalFirstOptions = {
  open?: OpenSocket;
  terms?: () => Promise<string[]> | string[];
  twoPass?: () => boolean;
  context?: () => AudioContext | null;
  capture?: typeof openDictationCapture;
  timing?: Partial<LinkTiming>;
};

export type TakeOutcome = {
  /** The bridge's transcript of the complete take, or null. */
  text: string | null;
  /** Why there is no text (null when there is). */
  miss: FinishMiss | null;
  /** Live words reached the composer during the take. */
  hadWords: boolean;
};

async function defaultTerms(): Promise<string[]> {
  try {
    const speechCaps = await import('../../speechCapabilities.ts');
    if (!speechCaps.supports(speechCaps.get(), 'keyterms')) return [];
    const { readListFast } = await import('../../keyterms.ts');
    return ((await readListFast()) || []).filter((t: unknown): t is string => typeof t === 'string');
  } catch {
    return [];
  }
}

export class LocalFirstSTTProvider implements STTProvider {
  private listener: ((ev: TranscriptEvent) => void) | null = null;
  private readonly opts: LocalFirstOptions;
  private abort: AbortController | null = null;
  private capture: DictationCapture | null = null;
  private framer: PcmFramer | null = null;
  private buffer: DictationBuffer | null = null;
  private link: DictationLink | null = null;
  private started = false;
  private hadWords = false;
  private result: TakeOutcome | null = null;
  private stateListener: ((s: LinkState) => void) | null = null;
  private limitListener: (() => void) | null = null;
  private lastAudioAt = 0;

  constructor(opts: LocalFirstOptions = {}) {
    this.opts = opts;
  }

  /** A take is running (start resolved, stop not yet called). */
  get active(): boolean { return this.started; }

  async start(opts?: { sessionId?: string | null; chatId?: string | null }): Promise<void> {
    if (this.started) return;
    // Synchronous up to the first await: the AudioContext is created inside
    // the user's gesture.
    const ctx = (this.opts.context ?? prepareDictationContext)();
    const abort = this.abort = new AbortController();
    const buffer = this.buffer = new DictationBuffer();
    const framer = this.framer = new PcmFramer();
    this.hadWords = false;
    this.result = null;
    this.lastAudioAt = 0;
    const link = this.link = new DictationLink({
      buffer,
      open: this.opts.open ?? openBrowserSocket,
      chat: opts?.chatId || opts?.sessionId || '',
      terms: this.opts.terms ?? defaultTerms,
      timing: this.opts.timing,
    });
    link.onWords = (text, final) => this.words(text, final);
    link.onRestart = () => log('[dictate-local] a fresh bridge is replaying the take — live words paused; the final transcript covers all of it');
    link.onState = (s) => { try { this.stateListener?.(s); } catch { /* listener */ } };
    // The network starts now, in parallel; nothing below waits for it.
    link.start();
    let firstAudio!: () => void;
    const audio = new Promise<void>((r) => { firstAudio = r; });
    let full = false;
    const onAudio = (samples: Float32Array, rate: number) => {
      if (this.framer !== framer) return;
      this.lastAudioAt = Date.now();
      for (const frame of framer.push(samples, rate)) {
        if (buffer.append(frame)) continue;
        if (!full) {
          full = true;
          log(`[dictate-local] take reached ${Math.round(buffer.durationMs / 1000)} s — the limit; stopping`);
          try { this.limitListener?.(); } catch { /* listener */ }
        }
        break;
      }
      firstAudio();
    };
    // A permission prompt can hold the microphone open-ended: a stop or
    // abortStart() must not wait for it (capture.ts frees the slot at once).
    const cancelled = new Promise<never>((_, reject) => abort.signal.addEventListener('abort',
      () => reject(new DOMException('Dictation start cancelled', 'AbortError')), { once: true }));
    const opening = (this.opts.capture ?? openDictationCapture)(ctx, onAudio, abort.signal);
    try {
      const cap = await Promise.race([opening, cancelled]);
      if (this.abort !== abort) { cap.close(); throw new DOMException('Dictation start superseded', 'AbortError'); }
      this.capture = cap;
    } catch (e) {
      opening.then((c) => c.close(), () => {});
      try { void ctx?.close(); } catch { /* closed */ }
      link.cancel();
      if (this.link === link) this.link = null;
      if (this.framer === framer) this.framer = null;
      throw e;
    }
    let late: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([audio, new Promise<void>((r) => { late = setTimeout(r, FIRST_AUDIO_WAIT_MS); })]);
    clearTimeout(late);
    if (abort.signal.aborted) throw Error('dictation cancelled while starting');
    if (!this.lastAudioAt) diag('[dictate-local] no audio yet after', FIRST_AUDIO_WAIT_MS, 'ms — recording anyway');
    this.started = true;
    log(`[dictate-local] recording (${this.capture.engine}, ${this.capture.rate} Hz); link ${link.state()}`);
  }

  private words(text: string, final: boolean): void {
    if (text.trim()) this.hadWords = true;
    try { this.listener?.({ type: 'transcript', text, is_final: final, role: 'user' }); }
    catch (e: any) { diag('[dictate-local] listener threw:', e?.message); }
  }

  /** The microphone goes quiet; the partial last frame joins the take. */
  private closeCapture(): void {
    this.capture?.close();
    this.capture = null;
    const framer = this.framer;
    this.framer = null;
    const tail = framer?.flush();
    if (tail && this.buffer && !this.buffer.full) this.buffer.append(tail);
  }

  async stop(): Promise<void> {
    this.abort?.abort();
    this.abort = null;
    this.closeCapture();
    this.link?.cancel();
    this.started = false;
  }

  async finish(timeoutMs: number): Promise<string | null> {
    const link = this.link;
    if (!link) return null;
    this.closeCapture();
    const twoPass = this.opts.twoPass ? this.opts.twoPass() : true;
    const backlog = link.buffer.backlog;
    const { text, miss } = await link.finish(timeoutMs, twoPass);
    this.result = { text, miss, hadWords: this.hadWords };
    log(`[dictate-local] finish: ${text !== null ? `bridge transcript (${text.length} chars, complete take)` : `no transcript (${miss})`}`
      + ` · take ${Math.round(link.buffer.durationMs / 100) / 10} s · backlog at stop ${backlog * FRAME_MS} ms · sockets ${link.connects}`);
    return text;
  }

  /** ✕ while the microphone is still opening (a permission prompt): give up
   *  the start; start() rejects with an AbortError. */
  abortStart(): void {
    if (!this.started) this.abort?.abort();
  }

  /** Stop waiting in finish() (it resolves null, miss 'cancelled'). */
  abandonFinish(): void {
    this.link?.cancel();
  }

  onTranscript(cb: (ev: TranscriptEvent) => void): Unsubscribe {
    this.listener = cb;
    return () => { if (this.listener === cb) this.listener = null; };
  }

  // ── Host surface (main.ts) ───────────────────────────────────────────

  onLinkState(cb: ((s: LinkState) => void) | null): void { this.stateListener = cb; }
  /** The take reached the length limit; the host should finish it. */
  onLimit(cb: (() => void) | null): void { this.limitListener = cb; }
  linkState(): LinkState { return this.link?.state() ?? 'ended'; }
  /** Stopping now would leave audio the live text does not cover. */
  needsFinish(): boolean { return this.started && !(this.link?.caughtUp ?? false); }
  /** Audio not yet acknowledged by the bridge, in ms. */
  backlogMs(): number { return (this.link?.buffer.backlog ?? 0) * FRAME_MS; }
  micStream(): MediaStream | null { return this.capture?.stream ?? null; }
  outcome(): TakeOutcome | null { return this.result; }
  /** The complete take as a WAV for the batch route; null if nothing was recorded. */
  recording(): { blob: Blob; durationMs: number } | null {
    const buffer = this.buffer;
    if (!buffer || buffer.last === 0) return null;
    return { blob: buffer.wav(BATCH_MAX_BYTES), durationMs: buffer.durationMs };
  }
  /** Drop the take's audio (after it was settled or discarded). */
  discard(): void {
    this.link?.cancel();
    this.buffer = null;
    this.link = null;
    this.result = null;
  }
}

/** The web's live dictation provider (picked by browserDictate.pickStreamingProvider). */
export const defaultLocalFirstProvider = new LocalFirstSTTProvider({
  twoPass: () => settings.get().dictationTwoPass !== false,
});
