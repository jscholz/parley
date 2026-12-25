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
 * Memory is bounded by the bridge's own live limit, and stored in 30 s
 * chunks (not one object per frame) so a long take costs its PCM and little
 * more: 14:59 is ~29 MB.
 */
import { FRAME_BYTES, framesToWav } from './dictationPcm.ts';

/** The bridge cuts a take at 15 minutes (dictation_final.MAX_SECONDS). */
export const LIVE_LIMIT_FRAMES = 15 * 60 * 50;
/** The web stops one second short, so the socket can still finish the take. */
export const MAX_FRAMES = LIVE_LIMIT_FRAMES - 50;
export const FRAME_MS = 20;
/** Frames per storage chunk (30 s). */
const CHUNK_FRAMES = 1500;

export class DictationBuffer {
  private chunks: Uint8Array[] = [];
  private count = 0;
  private acked = 0;
  private readonly max: number;

  constructor(max = MAX_FRAMES) {
    if (!(max > 0)) throw Error('capacity');
    this.max = max;
  }

  /** Store one 640-byte PCM frame; its sequence number, or 0 when full. */
  append(pcm: Uint8Array): number {
    if (pcm.byteLength !== FRAME_BYTES) throw Error('frame size');
    if (this.count >= this.max) return 0;
    const slot = this.count % CHUNK_FRAMES;
    if (slot === 0) this.chunks.push(new Uint8Array(CHUNK_FRAMES * FRAME_BYTES));
    this.chunks[this.chunks.length - 1].set(pcm, slot * FRAME_BYTES);
    return ++this.count;
  }

  get full(): boolean { return this.count >= this.max; }
  /** Highest sequence written. */
  get last(): number { return this.count; }
  get acknowledged(): number { return this.acked; }
  /** The first frame the bridge has not acknowledged. */
  get resumeFrom(): number { return this.acked + 1; }
  /** Unacknowledged frames. */
  get backlog(): number { return this.count - this.acked; }
  get durationMs(): number { return this.count * FRAME_MS; }

  /** Acks only move forward and never past what was written. */
  acknowledge(seq: number): void {
    this.acked = Math.max(this.acked, Math.min(this.count, seq));
  }

  /** A fresh bridge lost the take: replay it from the first frame. Always
   *  possible here, since every frame is kept. */
  restart(): boolean {
    this.acked = 0;
    return true;
  }

  /** The PCM of frame `seq` (a view, not a copy). */
  frame(seq: number): Uint8Array | null {
    if (!Number.isInteger(seq) || seq < 1 || seq > this.count) return null;
    const i = seq - 1;
    const at = (i % CHUNK_FRAMES) * FRAME_BYTES;
    return this.chunks[Math.floor(i / CHUNK_FRAMES)].subarray(at, at + FRAME_BYTES);
  }

  /** The wire packet for `seq`: big-endian sequence, then the PCM. */
  packet(seq: number): ArrayBuffer | null {
    const pcm = this.frame(seq);
    if (!pcm) return null;
    const out = new Uint8Array(4 + FRAME_BYTES);
    new DataView(out.buffer).setUint32(0, seq, false);
    out.set(pcm, 4);
    return out.buffer;
  }

  /** The recording from frame `from` (default: the whole take) as a WAV
   *  (see framesToWav for `maxBytes`). */
  wav(maxBytes?: number, from = 1): Blob {
    const start = Math.max(1, Math.min(from, this.count + 1));
    const parts: Uint8Array[] = [];
    let i = start - 1;
    while (i < this.count) {
      const chunk = Math.floor(i / CHUNK_FRAMES);
      const end = Math.min(this.count, (chunk + 1) * CHUNK_FRAMES);
      parts.push(this.chunks[chunk].subarray((i % CHUNK_FRAMES) * FRAME_BYTES, (end - chunk * CHUNK_FRAMES) * FRAME_BYTES));
      i = end;
    }
    return framesToWav(parts, maxBytes);
  }
}
