import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { waitForReady } from './lib.mjs';
export { MOCK_SETUP } from './capture-segments-survive-outage.mjs';

export const DESCRIPTION = 'Overlapping web segments cover every seam and stitch once';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const AUDIO_FIXTURE = 'capture-tone.wav';

function duration(input) {
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-ac', '1',
    '-ar', '48000', '-f', 's16le', '-'], { input, maxBuffer: 8e6 });
  assert(pcm.some(Boolean), 'silent segment');
  return pcm.length / 96;
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  const segments = [];
  page.on('request', req => {
    const match = req.url().match(/\/captures\/[^/]+\/segments\/(\d+)$/);
    if (match) segments[Number(match[1])] = {
      seq: Number(match[1]), t0_ms: Number(req.headers()['x-parley-t0-ms']),
      next_t0_ms: Number(req.headers()['x-parley-next-t0-ms']) || undefined,
      data: req.postDataBuffer(),
    };
  });
  await page.evaluate(() => document.getElementById('plus-menu-record-meeting').click());
  await page.waitForSelector('#capture-pill:not(.starting):visible');
  await page.waitForTimeout(31100);
  await page.click('#capture-pill-stop');
  await page.waitForSelector('#capture-pill', { state: 'hidden' });
  assert.equal(mock.getCaptures()[0].segments.length, segments.length);
  assert(segments.length >= 6);
  const lengths = segments.map(s => duration(s.data));
  const gaps = segments.slice(1).map((s, i) => s.t0_ms - segments[i].t0_ms - lengths[i]);
  log('seam ms (+gap, -overlap) ' + gaps.map(g => g.toFixed(2)).join(', '));
  assert(Math.max(...gaps) <= 20);
  const { ffmpegStitch, seamLimits, passOneAudio } = await import('../../proxy/parley/captureStitch.ts');
  const dir = await mkdtemp('.capture-seams-');
  try {
    const files = await Promise.all(segments.map(async s => {
      const file = `${process.cwd()}/${dir}/${s.seq}`;
      await writeFile(file, s.data);
      return file;
    }));
    const limits = seamLimits(segments);
    assert(limits.slice(0, -1).every(ms => ms > 0));
    const first = await passOneAudio(files[0], segments[0]);
    assert(Math.abs(duration(first.audio) - limits[0]) <= 1);
    const out = await ffmpegStitch(files, `${process.cwd()}/${dir}/mix.wav`, 'wav16k', undefined, limits);
    const stitched = duration(await readFile(out));
    const expected = segments.at(-1).t0_ms - segments[0].t0_ms + lengths.at(-1);
    log(`stitched ${stitched} ms, timeline ${expected} ms`);
    assert(Math.abs(stitched - expected) <= 20);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
