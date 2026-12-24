/**
 * @fileoverview Live-dictation PCM: the microphone's float samples at the
 * capture rate become 20 ms frames of 16 kHz mono PCM16 (little-endian), the
 * shape `audio-bridge/dictation_socket.py` accepts. A port of the iPhone's
 * `FramedPCM` (mobile/ios/ParleyNative/Core/MeetingVoice.swift): a box filter
 * that averages exactly the input that falls into each output sample, so any
 * capture rate (44.1, 48, 16 kHz…) frames the same way. Pure; no Web Audio.
 */

export const DICTATION_RATE = 16000;
/** 20 ms at 16 kHz. */
export const FRAME_SAMPLES = DICTATION_RATE / 50;
export const FRAME_BYTES = FRAME_SAMPLES * 2;

function toInt16(v: number): number {
  return Math.max(-32768, Math.min(32767, Math.trunc(v * 32768)));
}

export class PcmFramer {
  private weight = 0;
  private sum = 0;
  private frame = new Float32Array(FRAME_SAMPLES);
  private fill = 0;

  /** Feed one block of mono samples; returns every frame it completed. */
  push(input: Float32Array, rate: number): Uint8Array[] {
    if (!(rate > 0)) return [];
    const out: Uint8Array[] = [];
    const step = rate / DICTATION_RATE;
    for (let i = 0; i < input.length; i++) {
      const sample = input[i];
      let left = 1;
      while (left > 1e-9) {
        const take = Math.min(left, step - this.weight);
        this.sum += sample * take;
        left -= take;
        this.weight += take;
        if (this.weight >= step - 1e-9) {
          this.frame[this.fill++] = this.sum / step;
          this.weight = 0;
          this.sum = 0;
          if (this.fill === FRAME_SAMPLES) out.push(this.packet());
        }
      }
    }
    return out;
  }

  /** The partial frame at the end of a take, padded with silence; null if empty. */
  flush(): Uint8Array | null {
    if (this.weight > 0) this.frame[this.fill++] = this.sum / this.weight;
    this.weight = 0;
    this.sum = 0;
    if (this.fill === 0) return null;
    this.frame.fill(0, this.fill);
    this.fill = FRAME_SAMPLES;
    return this.packet();
  }

  private packet(): Uint8Array {
    const bytes = new Uint8Array(FRAME_BYTES);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < FRAME_SAMPLES; i++) view.setInt16(i * 2, toInt16(this.frame[i]), true);
    this.fill = 0;
    return bytes;
  }
}

/** RMS of a PCM16 frame, 0..1 — the local level that drives the waveform. */
export function frameLevel(frame: Uint8Array): number {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  let sum = 0;
  const n = frame.byteLength >> 1;
  for (let i = 0; i < n; i++) {
    const v = view.getInt16(i * 2, true) / 32768;
    sum += v * v;
  }
  return n ? Math.sqrt(sum / n) : 0;
}

/** A WAV of PCM16 frames at 16 kHz, or at 8 kHz (pairs averaged) when the
 *  16 kHz file would exceed `maxBytes` — the batch route's upload ceiling. */
export function framesToWav(frames: readonly Uint8Array[], maxBytes = Infinity): Blob {
  const samples = frames.length * FRAME_SAMPLES;
  const half = 44 + samples * 2 > maxBytes;
  const rate = half ? DICTATION_RATE / 2 : DICTATION_RATE;
  const count = half ? samples >> 1 : samples;
  const buf = new ArrayBuffer(44 + count * 2);
  const v = new DataView(buf);
  const str = (off: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + count * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, count * 2, true);
  let at = 44;
  let carry: number | null = null;
  for (const frame of frames) {
    const fv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const s = fv.getInt16(i * 2, true);
      if (!half) { v.setInt16(at, s, true); at += 2; continue; }
      if (carry === null) { carry = s; continue; }
      v.setInt16(at, Math.round((carry + s) / 2), true);
      at += 2;
      carry = null;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}
