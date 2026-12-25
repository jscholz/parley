/**
 * Chunked batch transcription for long recordings.
 *
 * Why: /transcribe is a single HTTP round-trip with a 60s client budget.
 * A 5-minute dictation can exceed that budget repeatedly, leaving the blob
 * in the outbox looping forever (queued → timeout → retry → timeout…).
 * Chunking bounds each round-trip: decode the stored blob to PCM, slice it
 * into ~80s segments with a small overlap, ship each as a WAV, then stitch
 * the per-chunk transcripts by deduplicating the overlapping words at each
 * seam so boundaries don't produce repeated or clipped phrases.
 *
 * Chunking happens at FLUSH time (not record time) on purpose: blobs
 * already sitting in the durable outbox — recorded before this code
 * existed — get picked up by the chunked path on their next flush.
 *
 * We can't byte-slice the stored blob (webm/mp4 containers — only the
 * first slice would carry the codec header), hence decode → PCM → WAV.
 * The decode always runs on the platform that recorded the blob, so the
 * codec is guaranteed decodable. WAV at 16kHz mono keeps chunks small
 * (~2.5MB per 80s) and is accepted by every batch STT provider.
 */

/** Clips longer than this get the chunked path. Comfortably above the
 *  3-minute memos the flat 60s budget already handles, comfortably below
 *  the 5-minute clips that wedge it. */
export const CHUNK_THRESHOLD_MS = 150_000;
/** Per-chunk slice length. 80s of 16k mono WAV ≈ 2.5MB — uploads in
 *  seconds, transcribes well inside the 60s budget. */
export const CHUNK_SEC = 80;
/** Seam overlap. Long enough that a word split by a chunk boundary is
 *  fully audible in at least one chunk; short enough that the dedup
 *  window stays a handful of words. */
export const OVERLAP_SEC = 2.5;
/** Decode/render sample rate. 16k mono is what STT wants; resampling at
 *  decode time keeps the PCM buffer ~20MB for a 5-min clip instead of
 *  ~115MB at 48k stereo. */
export const TARGET_RATE = 16_000;

/** Size fallback when durationMs is unknown: the recorder targets 24kbps,
 *  so 2.5MB ≈ 13+ min webm — but iOS can ignore the bitrate hint and emit
 *  much fatter AAC, so treat any multi-MB blob as long. */
const SIZE_THRESHOLD_BYTES = 2_500_000;

export function needsChunking(durationMs?: number, blobSize?: number): boolean {
  if (durationMs && durationMs > 0) return durationMs > CHUNK_THRESHOLD_MS;
  return (blobSize ?? 0) > SIZE_THRESHOLD_BYTES;
}

/** Decode any recorded container (webm/opus, mp4/AAC, wav) to 16kHz mono
 *  PCM. OfflineAudioContext resamples to its own rate during decode, so
 *  the full-rate buffer never materializes. Browser-only (no unit test). */
export async function decodeToMono16k(blob: Blob): Promise<Float32Array> {
  const buf = await blob.arrayBuffer();
  // A live dictation's recording is already PCM16 mono WAV (16 kHz, or 8 kHz
  // past the upload ceiling): read it directly. decodeAudioData would hold
  // the decoded take AND a copy — over 100 MB for a 15-minute take.
  const direct = pcm16WavToMono16k(buf);
  if (direct) return direct;
  const Ctx: typeof OfflineAudioContext =
    (globalThis as any).OfflineAudioContext || (globalThis as any).webkitOfflineAudioContext;
  const ctx = new Ctx(1, 1, TARGET_RATE);
  const decoded: AudioBuffer = await ctx.decodeAudioData(buf);
  if (decoded.numberOfChannels === 1) return decoded.getChannelData(0).slice();
  // Mix down to mono: equal-weight average.
  const n = decoded.length;
  const out = new Float32Array(n);
  for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
    const data = decoded.getChannelData(ch);
    for (let i = 0; i < n; i++) out[i] += data[i];
  }
  const scale = 1 / decoded.numberOfChannels;
  for (let i = 0; i < n; i++) out[i] *= scale;
  return out;
}

/** A canonical 44-byte-header PCM16 mono WAV at 16 or 8 kHz as 16 kHz
 *  float samples (8 kHz doubled by linear interpolation); null for anything
 *  else (the caller decodes it the general way). */
export function pcm16WavToMono16k(buf: ArrayBuffer): Float32Array | null {
  if (buf.byteLength < 44) return null;
  const v = new DataView(buf);
  const tag = (off: number) => String.fromCharCode(v.getUint8(off), v.getUint8(off + 1), v.getUint8(off + 2), v.getUint8(off + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE' || tag(12) !== 'fmt ' || tag(36) !== 'data') return null;
  if (v.getUint16(20, true) !== 1 || v.getUint16(22, true) !== 1 || v.getUint16(34, true) !== 16) return null;
  const rate = v.getUint32(24, true);
  if (rate !== TARGET_RATE && rate !== TARGET_RATE / 2) return null;
  const n = Math.min(v.getUint32(40, true), buf.byteLength - 44) >> 1;
  const up = rate === TARGET_RATE ? 1 : 2;
  const out = new Float32Array(n * up);
  for (let i = 0; i < n; i++) {
    const s = v.getInt16(44 + i * 2, true) / 32768;
    if (up === 1) { out[i] = s; continue; }
    const next = i + 1 < n ? v.getInt16(44 + (i + 1) * 2, true) / 32768 : s;
    out[2 * i] = s;
    out[2 * i + 1] = (s + next) / 2;
  }
  return out;
}

/** Slice PCM into chunks of chunkSec with overlapSec carried into the next
 *  chunk's head. Last chunk absorbs the remainder; a sub-overlap tail is
 *  never emitted alone. */
export function slicePcm(
  pcm: Float32Array,
  rate: number = TARGET_RATE,
  chunkSec: number = CHUNK_SEC,
  overlapSec: number = OVERLAP_SEC,
): Float32Array[] {
  const chunkLen = Math.floor(chunkSec * rate);
  const stride = Math.floor((chunkSec - overlapSec) * rate);
  if (pcm.length <= chunkLen || stride <= 0) return [pcm];
  const out: Float32Array[] = [];
  let start = 0;
  while (start + chunkLen < pcm.length) {
    out.push(pcm.subarray(start, start + chunkLen));
    start += stride;
  }
  out.push(pcm.subarray(start));
  return out;
}

/** Encode mono float PCM as a 16-bit PCM WAV blob. */
export function encodeWav(pcm: Float32Array, rate: number = TARGET_RATE): Blob {
  const dataLen = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataLen);
  const v = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  v.setUint32(4, 36 + dataLen, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  v.setUint32(16, 16, true);        // fmt chunk size
  v.setUint16(20, 1, true);         // PCM
  v.setUint16(22, 1, true);         // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);  // byte rate
  v.setUint16(32, 2, true);         // block align
  v.setUint16(34, 16, true);        // bits per sample
  writeStr(36, 'data');
  v.setUint32(40, dataLen, true);
  let off = 44;
  for (let i = 0; i < pcm.length; i++, off += 2) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    v.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

const normalizeWord = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/** Max words considered when matching a seam. ~2.5s of speech is 5-8
 *  words; 24 leaves slack for fast talkers + a misjudged boundary. */
const SEAM_WINDOW_WORDS = 24;
/** Two transcriptions of the same overlap audio can disagree slightly
 *  (punctuation, a homophone). Accept a seam match when at least 75% of
 *  the aligned words agree instead of demanding an exact run. */
const SEAM_MATCH_RATIO = 0.75;

/** Expand words into comparison tokens, splitting digit runs into single
 *  digits. Two STT passes can format the same spoken digits differently
 *  ("1234567." vs "34567,"), hiding the seam overlap inside one token —
 *  per-digit tokens make it visible again. owner[i] = source word index,
 *  so a match can be mapped back to whole words. */
function expandForSeam(words: string[]): { toks: string[]; owner: number[] } {
  const toks: string[] = [];
  const owner: number[] = [];
  for (let i = 0; i < words.length; i++) {
    const norm = normalizeWord(words[i]);
    const parts = norm.match(/\d|\D+/g) ?? [''];
    for (const t of parts) { toks.push(t); owner.push(i); }
  }
  return { toks, owner };
}

/** Join per-chunk transcripts, removing the words duplicated by the audio
 *  overlap at each seam. For each adjacent pair, find the longest n
 *  (3..window) where the left part's last n seam tokens align with the
 *  right part's first n at ≥ SEAM_MATCH_RATIO, with the cut landing on a
 *  word boundary of the right part; drop those right-part words. No
 *  acceptable alignment → plain join (better a rare doubled word than a
 *  dropped one). */
export function stitchTranscripts(parts: string[]): string {
  const nonEmpty = parts.map(p => (p || '').trim()).filter(Boolean);
  if (nonEmpty.length === 0) return '';
  let acc = nonEmpty[0];
  for (let p = 1; p < nonEmpty.length; p++) {
    const right = nonEmpty[p];
    const accWords = acc.split(/\s+/);
    const rightWords = right.split(/\s+/);
    const left = expandForSeam(accWords.slice(-SEAM_WINDOW_WORDS));
    const rightExp = expandForSeam(rightWords.slice(0, SEAM_WINDOW_WORDS));
    const maxN = Math.min(left.toks.length, rightExp.toks.length);
    let cutWords = 0;
    for (let n = maxN; n >= 3; n--) {
      // Never cut mid-word (e.g. inside a multi-digit number).
      if (n < rightExp.toks.length && rightExp.owner[n] === rightExp.owner[n - 1]) continue;
      const tail = left.toks.slice(-n);
      let matches = 0;
      for (let i = 0; i < n; i++) {
        if (tail[i] === rightExp.toks[i]) matches++;
      }
      if (matches / n >= SEAM_MATCH_RATIO) { cutWords = rightExp.owner[n - 1] + 1; break; }
    }
    const remainder = rightWords.slice(cutWords).join(' ');
    acc = remainder ? `${acc} ${remainder}` : acc;
  }
  return acc;
}
