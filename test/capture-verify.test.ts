// scripts/capture-verify.mjs — writing off a known loss (2026-12-31: a
// meeting lost 2 min 14 s to an iOS interruption; the owner looked at it and
// did not want the daily digest to keep flagging it). `--acknowledge` writes
// loss-ack.json beside the capture's manifest; `--digest` then reports the
// recording as acknowledged and exits 0; the single-capture verdict still
// says INCOMPLETE, with the acknowledgement. Scratch captures directory.
// Strip-only TS: no enums / parameter properties.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'capture-verify.mjs');
const LOST = 'cap_1798751360830_361281';
const WHOLE = 'cap_1798751000000_aaaaaa';
let root = '';

function run(...args: string[]): { code: number; out: string } {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, PARLEY_CAPTURES_DIR: root } });
  return { code: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

/** Native-recorder segments: one every 5 s over [fromMs, toMs). */
function segments(fromMs: number, toMs: number, firstSeq: number) {
  const out = [];
  for (let t = fromMs, seq = firstSeq; t < toMs; t += 5000, seq++) out.push({ seq, t0_ms: t, bytes: 81_000, mime: 'audio/mp4', sha256: 'x' });
  return out;
}

async function writeCapture(id: string, manifest: Record<string, unknown>, journal: string[]) {
  const dir = path.join(root, id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ id, status: 'complete', ...manifest }));
  await fs.writeFile(path.join(dir, 'health.json'), JSON.stringify({ engine: 'native', build: 'native 0.1' }));
  if (journal.length) await fs.writeFile(path.join(dir, 'journal.log'), journal.join('\n') + '\n');
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'parley-capture-verify-'));
  const ended = Date.now() - 3600_000;
  // The shape of the 2026-12-31 meeting: 7:51 long, audio to +5:31, one last segment at +7:45.
  const started = ended - 470_902;
  const tail = '| cat=AVAudioSessionCategoryPlayAndRecord mode=AVAudioSessionModeDefault opts=40 in=none out=Speaker app=active';
  const failed = [];
  for (let n = 2; n <= 44; n++) failed.push(`2026-12-31T21:14:55.818Z +${334988 + (n - 2) * 3000}ms re-acquire failed (retry, attempt ${n}): no audio input available [ParleyNative.NativeRecorder.RecorderError 2] ${tail}`);
  await writeCapture(LOST, {
    title: 'Meeting 2026-12-31', started_at: started, ended_at: ended,
    segments: [...segments(322, 331_000, 0), { seq: 67, t0_ms: 464_834, bytes: 75_283, mime: 'audio/mp4', sha256: 'x' }],
  }, [
    `2026-12-31T21:09:21.205Z +375ms system alerts do not interrupt; started rate=48000 ch=1 ${tail}`,
    `2026-12-31T21:14:51.794Z +330964ms INTERRUPTED: iOS audio interruption reason=0 ${tail}`,
    `2026-12-31T21:14:52.810Z +331980ms re-acquire failed (retry, attempt 1): Session activation failed [NSOSStatusErrorDomain 560557684 '!int'] ${tail}`,
    ...failed,
    `2026-12-31T21:17:05.667Z +464836ms RESUMED after 133872 ms (retry, attempt 45) ${tail}`,
    `2026-12-31T21:17:09.270Z +468439ms stopped sealed=68 interruptions=1 lost_ms=133872 ${tail}`,
  ]);
  await writeCapture(WHOLE, { title: 'Standup', started_at: ended - 7200_000, ended_at: ended - 7200_000 + 96_000, segments: segments(300, 96_000, 0) }, []);
});
after(async () => { await fs.rm(root, { recursive: true, force: true }); });

test('capture-verify: an unacknowledged loss fails the digest and the single verdict', () => {
  const digest = run('--digest', '24');
  assert.equal(digest.code, 1, digest.out);
  assert.match(digest.out, /1 of 2 recording\(s\) in 24h are MISSING AUDIO: "Meeting 2026-12-31" 1:30 of 7:51/);
  const one = run(LOST);
  assert.equal(one.code, 1, one.out);
  assert.match(one.out, /VERDICT: INCOMPLETE — 1:30 of 7:51 has no audio\n$/);
  assert.doesNotMatch(one.out, /ACKNOWLEDGED/);
});

test('capture-verify: the single verdict gives the recorder\'s own count and does not bury RESUMED under attempts', () => {
  const one = run(LOST);
  assert.match(one.out, /by the recorder's own journal: 1 interruption\(s\), 2:14 without the microphone — the 1:30 above is a floor/);
  assert.match(one.out, /attempt 2\): no audio input available/);
  assert.match(one.out, /… 42 more attempt\(s\) failed the same way/);
  assert.doesNotMatch(one.out, /attempt 30\)/);
  assert.match(one.out, /RESUMED after 133872 ms \(retry, attempt 45\)/);
});

test('capture-verify: --acknowledge refuses what it cannot write off', async () => {
  assert.equal(run('--acknowledge', LOST).code, 2, 'a reason is required');
  assert.equal(run('--acknowledge', LOST, '   ').code, 2);
  assert.equal(run('--acknowledge', 'cap_1_nope', 'gone').code, 2, 'no such capture');
  const whole = run('--acknowledge', WHOLE, 'nothing wrong with it');
  assert.equal(whole.code, 2, whole.out);
  assert.match(whole.out, /nothing to acknowledge/);
  await assert.rejects(fs.access(path.join(root, LOST, 'loss-ack.json')));
  await assert.rejects(fs.access(path.join(root, WHOLE, 'loss-ack.json')));
});

test('capture-verify: --acknowledge writes an ack file, leaves the ledger and journal alone, and clears the digest', async () => {
  const dir = path.join(root, LOST);
  const before = { manifest: await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'), journal: await fs.readFile(path.join(dir, 'journal.log'), 'utf8') };
  const reason = 'iOS took the microphone for 2:14; written off by the owner';
  const ack = run('--acknowledge', LOST, reason);
  assert.equal(ack.code, 0, ack.out);
  const written = JSON.parse(await fs.readFile(path.join(dir, 'loss-ack.json'), 'utf8'));
  assert.equal(written.capture_id, LOST);
  assert.equal(written.reason, reason);
  assert.equal(written.wall_ms, 470_902);
  assert.equal(written.missing_ms, written.gaps.reduce((a: number, g: { from_ms: number; to_ms: number }) => a + g.to_ms - g.from_ms, 0));
  assert.ok(!Number.isNaN(Date.parse(written.acknowledged_at)));
  assert.equal(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'), before.manifest);
  assert.equal(await fs.readFile(path.join(dir, 'journal.log'), 'utf8'), before.journal);

  const digest = run('--digest', '24');
  assert.equal(digest.code, 0, digest.out);
  assert.doesNotMatch(digest.out, /MISSING AUDIO/);
  assert.match(digest.out, /2 recording\(s\) in 24h, none with unacknowledged missing audio; 1 with an acknowledged loss \("Meeting 2026-12-31" 1:30 of 7:51: iOS took the microphone/);

  const one = run(LOST);
  assert.equal(one.code, 1, 'the verdict is still the truth');
  assert.match(one.out, /NO AUDIO for 1:30/);
  assert.match(one.out, /ACKNOWLEDGED \S+: iOS took the microphone for 2:14; written off by the owner/);
  assert.match(one.out, /VERDICT: INCOMPLETE — 1:30 of 7:51 has no audio \(loss acknowledged\)/);
  assert.match(run('--last', '5').out, /ACKED {2}/);
});

test('capture-verify: an acknowledgement does not cover audio that goes missing afterwards', async () => {
  const file = path.join(root, LOST, 'manifest.json');
  const original = await fs.readFile(file, 'utf8');
  const m = JSON.parse(original);
  m.segments = m.segments.filter((s: { t0_ms: number }) => s.t0_ms < 200_000 || s.t0_ms > 400_000);
  await fs.writeFile(file, JSON.stringify(m));
  try {
    const digest = run('--digest', '24');
    assert.equal(digest.code, 1, digest.out);
    assert.match(digest.out, /MISSING AUDIO: "Meeting 2026-12-31"/);
    assert.match(run(LOST).out, /…but that covered 1:30; \d:\d\d is missing now/);
  } finally {
    await fs.writeFile(file, original);
  }
  assert.equal(run('--digest', '24').code, 0);
});
