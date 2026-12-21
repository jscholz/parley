/**
 * Segment stitching — ffmpeg concat-demuxer over a capture's sealed
 * segments (all one codec: a single recorder config produced them).
 * Shared by the diarize pass (16k mono WAV — what batch STT wants) and
 * the playback endpoint (mono AAC/m4a — ~10× smaller, streams + seeks
 * well in <audio>). Extracted from captureTranscribe.ts when the
 * player strip needed the same primitive (capture plan §3.6).
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SegmentMeta } from './capture.ts';
import { promises as fs } from 'node:fs';

export type StitchFormat = 'wav16k' | 'm4a';

/** ffmpeg speechnorm filter (expansion 12.5, slow raise, channels
 *  linked) — see the note at the call site. Exported for the tests. */
export const SPEECH_NORMALISE = 'speechnorm=e=12.5:r=0.0001:l=1';

const run = promisify(execFile);

// Only trim when the successor really exists. A crash during handoff
// may leave the outgoing file as the only durable copy of its tail.
export function seamLimits(units: SegmentMeta[]): (number | undefined)[] {
  return units.map((s, i) => {
    const next = units[i + 1];
    return next && next.seq === s.seq + 1 && s.next_t0_ms === next.t0_ms
      ? next.t0_ms - s.t0_ms : undefined;
  });
}

// Pass one runs before the successor uploads. Its start event was
// recorded with this seal. Leave the original bytes and SHA untouched.
export async function passOneAudio(file: string, seg: SegmentMeta) {
  if (seg.next_t0_ms == null) return { audio: await fs.readFile(file), mime: seg.mime };
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file,
    '-af', trimFilter(seg.next_t0_ms - seg.t0_ms), '-ac', '1', '-ar', '16000',
    '-f', 'wav', 'pipe:1'], { encoding: 'buffer', maxBuffer: 16_000_000, timeout: 30_000 });
  return { audio: stdout, mime: 'audio/wav' };
}

function trimFilter(ms?: number) {
  // Count decoded samples, independent of container start PTS/encoder delay.
  return 'asetpts=N/SR/TB' + (ms == null ? '' : `,atrim=duration=${ms / 1000}`);
}

// Bound open inputs even for hours of five-second files. Decode each
// independently for codec priming, then concat lossless batches.
async function trimmedBatches(files: string[], limits: (number | undefined)[], dir: string) {
  const parts: string[] = [];
  for (let i = 0; i < files.length; i += 32) {
    const batch = files.slice(i, i + 32);
    const filters = batch.map((_, j) => `[${j}:a]${trimFilter(limits[i + j])}[a${j}]`);
    const inputs = batch.map((_, j) => `[a${j}]`).join('');
    filters.push(`${inputs}concat=n=${batch.length}:v=0:a=1`);
    const part = `${dir}/${i}.flac`;
    await run('ffmpeg', ['-v', 'error', ...batch.flatMap(f => ['-i', f]),
      '-filter_complex', filters.join(';'), '-ac', '1', '-ar', '48000', part], { timeout: 600_000 });
    parts.push(part);
  }
  return parts;
}

/** Concat + transcode `segmentFiles` (in order) into `outFile`.
 *  Returns outFile. Throws with ffmpeg's stderr tail on failure. */
export async function ffmpegStitch(
  segmentFiles: string[],
  outFile: string,
  format: StitchFormat = 'wav16k',
  contextMs?: number,
  limits: (number | undefined)[] = [],
): Promise<string> {
  if (limits.some(ms => ms != null)) {
    const dir = await fs.mkdtemp(outFile + '.parts-');
    try {
      const parts = await trimmedBatches(segmentFiles, limits, dir);
      return await ffmpegStitch(parts, outFile, format, contextMs);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
  const listFile = `${outFile}.list.txt`;
  await fs.writeFile(
    listFile,
    segmentFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'),
  );
  const args = ['-y', '-f', 'concat', '-safe', '0', '-i', listFile];
  // Speech-level normalisation BEFORE encoding (field 2026-10-09/10): a
  // phone on a meeting-room table records at -50 dB mean, and Deepgram's
  // v2 diarizer collapses such audio to a single speaker (a 63-minute
  // four-person meeting rendered as one "Speaker 0" turn; reproduced
  // deterministically on the raw stitch, four speakers again on the
  // same audio normalised). speechnorm is the purpose-built speech
  // filter: ~1 s/hour of CPU, no look-ahead pass. Applied to BOTH
  // outputs so playback of a quiet meeting is audible too.
  if (contextMs) {
    const cut = contextMs / 1000;
    args.push('-filter_complex',
      `[0:a]asplit=2[a][b];[a]atrim=end=${cut},asetpts=PTS-STARTPTS,apad=pad_dur=1[p];`
      + `[b]atrim=start=${cut},asetpts=PTS-STARTPTS[q];[p][q]concat=n=2:v=0:a=1,${SPEECH_NORMALISE}`);
  } else args.push('-af', SPEECH_NORMALISE);
  if (format === 'wav16k') args.push('-ac', '1', '-ar', '16000');
  // +faststart moves the moov index to the FRONT of the file. ffmpeg's
  // default writes it last; Chrome copes by range-reading the tail
  // first, WebKit/AVFoundation (iOS, Safari, the CAP shell) is far less
  // forgiving of index-at-end MP4 over HTTP. Playback files stitched
  // before 2026-09-19 lack this — captureAudio.ts re-stitches them.
  else args.push('-ac', '1', '-c:a', 'aac', '-b:a', '48k', '-movflags', '+faststart');
  args.push(outFile);
  try {
    await new Promise<void>((resolve, reject) => {
      execFile('ffmpeg', args, { timeout: 600_000 }, (err, _out, stderr) => {
        if (err) reject(new Error(`ffmpeg: ${String(stderr).slice(-400)}`));
        else resolve();
      });
    });
  } catch (err) {
    // A killed/failed ffmpeg leaves a PARTIAL outFile — existence is
    // the playback endpoint's cache key, so a torn file would be
    // served forever (audit 2026-07-09 #8). Remove both artifacts.
    await fs.unlink(outFile).catch(() => { /* never written */ });
    await fs.unlink(listFile).catch(() => { /* best-effort */ });
    throw err;
  }
  await fs.unlink(listFile).catch(() => { /* best-effort */ });
  return outFile;
}
