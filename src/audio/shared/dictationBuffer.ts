/**
 * @fileoverview The web counterpart of the iPhone's `DictationBuffer`
 * (mobile/ios/ParleyNative/Core/DictationBuffer.swift). The capture is the
 * only writer; a socket reads with its own cursor, so sending a frame never
 * consumes the only copy of audio the bridge has not acknowledged.
 *
 * Frames carry absolute sequence numbers (1-based, 20 ms each), so an
 * offset is `(seq - 1) * 20 ms` from the first sample of the take. Unlike
 * the phone (whose complete clip is a file on disk), the web keeps every
 * frame of the take in memory: it is both the socket's replay source and the
 * complete recording handed to the batch route when the socket cannot finish.
 * Memory is bounded by the bridge's own live limit.
 */
import { FRAME_BYTES, framesToWav } from './dictationPcm.ts';

/** The bridge cuts a take at 15 minutes (dictation_final.MAX_SECONDS). */
export const LIVE_LIMIT_FRAMES = 15 * 60 * 50;
/** The web stops one second short, so the socket can still finish the take. */
export const MAX_FRAMES = LIVE_LIMIT_FRAMES - 50;
export const FRAME_MS = 20;

export class DictationBuffer {
  private frames: Uint8Array[] = [];
  private acked = 0;
  private readonly max: number;

  constructor(max = MAX_FRAMES) {
    if (!(max > 0)) throw Error('capacity');
    this.max = max;
  }

  /** Store one 640-byte PCM frame; its sequence number, or 0 when full. */
  append(pcm: Uint8Array): number {
    if (pcm.byteLength !== FRAME_BYTES) throw Error('frame size');
    if (this.frames.length >= this.max) return 0;
    this.frames.push(pcm);
    return this.frames.length;
  }

  get full(): boolean { return this.frames.length >= this.max; }
  /** Highest sequence written. */
  get last(): number { return this.frames.length; }
  get acknowledged(): number { return this.acked; }
  /** The first frame the bridge has not acknowledged. */
  get resumeFrom(): number { return this.acked + 1; }
  /** Unacknowledged frames. */
  get backlog(): number { return this.frames.length - this.acked; }
  get durationMs(): number { return this.frames.length * FRAME_MS; }

  /** Acks only move forward and never past what was written. */
  acknowledge(seq: number): void {
    this.acked = Math.max(this.acked, Math.min(this.frames.length, seq));
  }

  /** A fresh bridge lost the take: replay it from the first frame. Always
   *  possible here, since every frame is kept. */
  restart(): boolean {
    this.acked = 0;
    return true;
  }

  /** The wire packet for `seq`: big-endian sequence, then the PCM. */
  packet(seq: number): ArrayBuffer | null {
    if (!Number.isInteger(seq) || seq < 1 || seq > this.frames.length) return null;
    const out = new Uint8Array(4 + FRAME_BYTES);
    new DataView(out.buffer).setUint32(0, seq, false);
    out.set(this.frames[seq - 1], 4);
    return out.buffer;
  }

  /** The complete recording as a WAV (see framesToWav for `maxBytes`). */
  wav(maxBytes?: number): Blob {
    return framesToWav(this.frames, maxBytes);
  }
}
