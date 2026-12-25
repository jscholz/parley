/**
 * @fileoverview STT (speech-to-text) provider abstraction.
 *
 * Vendor-neutral interface for streaming transcription. Implementations:
 * `LocalFirstSTTProvider` (src/audio/realtime/localFirstDictation.ts — the
 * web's live dictation since 2026-12-24: the mic records into a local buffer
 * that a socket drains to the audio-bridge), `BrowserSTTProvider` (Web
 * Speech) and `WebRTCSTTProvider` (src/audio/realtime/realtime.ts, the
 * earlier WebRTC-track dictation; no production caller now). Tests can ship a
 * `MockSTTProvider` that fires synthetic transcript events directly,
 * without WebRTC or any real STT backend.
 *
 * The interface is intentionally small — just enough to drive the
 * dictation state machines (`dictate.ts` for cursor-aware injection,
 * `dictation.ts` for silence/commit-phrase auto-dispatch). It is NOT
 * a full audio pipeline contract; mic acquisition, TTS playback, data-
 * channel dispatch etc. remain implementation concerns of the concrete
 * provider.
 *
 * Event shape matches the current data-channel envelope from
 * `connection.ts` so existing handlers work unchanged when an
 * STTProvider is dropped in.
 */

/** A single transcript event from the STT pipeline. Both interim
 *  (in-flight, may be revised) and final segments use this shape; the
 *  `is_final` flag distinguishes them. `role` distinguishes user
 *  speech (mic) from any side-channel transcripts the provider may
 *  surface (e.g. assistant TTS captions in talk mode). */
export interface TranscriptEvent {
  type: 'transcript';
  text: string;
  is_final: boolean;
  role: 'user' | 'assistant';
  /** Each word with its start and end, in seconds on the provider's take
   *  clock (`takeTime`), when the provider reports them. Absent: untimed
   *  (dictate.ts then places the whole phrase by when it first appeared). */
  words?: readonly TimedWord[];
}

/** [text, start, end]: the word as written (provider punctuation kept), and
 *  its start and end in seconds since the take's first sample. */
export type TimedWord = readonly [string, number, number];

/** A complete-take transcript, with word times when the provider has them. */
export interface TimedText {
  text: string;
  words?: readonly TimedWord[];
}

/** Unsubscribe handle returned by `onTranscript`. Calling it removes
 *  the listener; safe to call multiple times. */
export type Unsubscribe = () => void;

/** Lifecycle + transcript surface for a streaming STT provider.
 *
 *   start(opts) opens the upstream session (mic capture, peer
 *               connection, etc. depending on impl) and begins
 *               feeding audio. Resolves once the pipe is hot.
 *   stop()      closes the session. Idempotent — safe to call when
 *               not started.
 *   onTranscript(cb)
 *               registers a transcript listener. Returns an
 *               unsubscribe function. Multiple listeners are NOT
 *               required by the contract — implementations may
 *               support a single listener and replace on each call.
 *               Callers that need fan-out should multiplex above this
 *               layer.
 */
export interface STTProvider {
  start(opts?: { sessionId?: string | null; chatId?: string | null }): Promise<void>;
  stop(): Promise<void>;
  onTranscript(cb: (ev: TranscriptEvent) => void): Unsubscribe;
  /** Two-pass dictation (optional; 2026-12-17): stop sending audio and ask
   *  for the whole session transcribed again in one pass. Resolves to that
   *  text, or null when it cannot be had (no support, error, timeout, or
   *  the session's audio is incomplete). Does not stop the session —
   *  stop() still does that. */
  finish?(timeoutMs: number): Promise<string | TimedText | null>;
  /** Seconds of audio recorded in this take so far — the clock its word times
   *  are on (optional). dictate.ts stamps each caret move with it, so a word
   *  spoken before the move is placed before it, however late it arrives. */
  takeTime?(): number;
}
