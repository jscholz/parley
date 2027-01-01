#!/usr/bin/env node
// Did a recording capture the whole meeting? A verdict from what the
// SERVER holds — the segment ledger, the phone's health reports and the
// native recorder's journal — not from what the app showed.
//
//   node scripts/capture-verify.mjs            # the latest capture
//   node scripts/capture-verify.mjs <cap_id>   # a specific one
//   node scripts/capture-verify.mjs --last 5   # a one-line verdict for each
//   node scripts/capture-verify.mjs --digest [hours]              # one line for the daily health digest
//   node scripts/capture-verify.mjs --acknowledge <cap_id> "<reason>"   # write off a known loss
//
// Exit 0 = whole (no stretch without audio longer than 10 s beyond a
// segment), 1 = audio missing, 2 = no such capture / nothing to acknowledge.
//
// --acknowledge writes loss-ack.json next to the capture's manifest (the
// manifest and the journal are never touched). It covers the loss as
// measured at that moment: the digest then reports the recording as
// acknowledged instead of MISSING AUDIO — and as missing again if more audio
// goes. The single-capture verdict stays INCOMPLETE and shows both.
//
// Written 2026-12-09 as the acceptance test for the native recorder: start
// a recording, lock the phone, leave it three minutes, stop, run this.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.env.PARLEY_CAPTURES_DIR || path.join(process.env.PARLEY_HOME || path.join(os.homedir(), '.parley'), 'captures');
const args = process.argv.slice(2);
const SEGMENT_MS = 45_000, SLACK_MS = 10_000;
const fmt = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60; return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(r).padStart(2, '0')}`; };

function ids() {
  return fs.readdirSync(root).filter((d) => /^cap_\d+_/.test(d) && fs.existsSync(path.join(root, d, 'manifest.json')))
    .sort((a, b) => Number(b.split('_')[1]) - Number(a.split('_')[1]));
}
function coverage(m) {
  const wall = Math.max(0, (m.ended_at ?? Date.now()) - m.started_at);
  const segs = [...(m.segments || [])].sort((a, b) => a.t0_ms - b.t0_ms);
  const gaps = []; let covered = 0;
  for (const s of segs) { if (s.t0_ms - covered > SLACK_MS) gaps.push([covered, s.t0_ms]); covered = Math.max(covered, s.t0_ms + SEGMENT_MS); }
  if (wall - covered > SLACK_MS) gaps.push([Math.min(covered, wall), wall]);
  return { wall, gaps, missing: gaps.reduce((a, [f, t]) => a + (t - f), 0) };
}
function load(id) {
  const dir = path.join(root, id);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  let health = null; try { health = JSON.parse(fs.readFileSync(path.join(dir, 'health.json'), 'utf8')); } catch { /* none */ }
  let journal = []; try { journal = fs.readFileSync(path.join(dir, 'journal.log'), 'utf8').split('\n').filter(Boolean); } catch { /* none */ }
  return { m, health, journal };
}
const ACK_FILE = 'loss-ack.json';
/** The acknowledgement, if there is one and it still covers what is missing. */
function readAck(id, c) {
  let ack = null;
  try { ack = JSON.parse(fs.readFileSync(path.join(root, id, ACK_FILE), 'utf8')); } catch { return null; }
  if (!ack || typeof ack.reason !== 'string' || !Number.isFinite(ack.missing_ms)) return null;
  return { ...ack, covers: c.missing <= ack.missing_ms + SLACK_MS };
}
/** What the recorder itself counted (its journal), which the ledger's floor understates: the ledger counts
 *  every segment as if it were 45 s long, the native recorder's are 5 s. */
function recorderCount(journal) {
  const interruptions = journal.filter((l) => /INTERRUPTED: /.test(l)).length;
  const stopped = [...journal].reverse().find((l) => / stopped sealed=/.test(l));
  const fromStop = stopped && /lost_ms=(\d+)/.exec(stopped);
  const lost = fromStop ? Number(fromStop[1]) : journal.reduce((a, l) => a + Number(/RESUMED after (\d+) ms/.exec(l)?.[1] || 0), 0);
  return interruptions ? { interruptions, lost } : null;
}
/** Every attempt to get the microphone back is a journal line (2026-12-31); a run of attempts that failed the
 *  same way prints as its first line and a count, so RESUMED is never pushed off the end. */
function collapseAttempts(lines) {
  const out = [];
  const key = (l) => { const m = /re-acquire failed \(retry, attempt \d+\): ([^|]*)/.exec(l); return m ? m[1].trim() : null; };
  let run = null, more = 0;
  const flush = () => { if (more) out.push(`… ${more} more attempt(s) failed the same way`); more = 0; };
  for (const l of lines) {
    const k = key(l);
    if (k && k === run) { more++; continue; }
    flush(); run = k; out.push(l);
  }
  flush();
  return out;
}
function verdictLine(id) {
  const { m, health, journal } = load(id);
  const c = coverage(m);
  const when = new Date(m.started_at).toISOString().slice(0, 16).replace('T', ' ');
  const ok = c.missing === 0;
  const ints = journal.filter((l) => /INTERRUPTED: /.test(l)).length;
  const ack = ok ? null : readAck(id, c);
  return { ok, text: `${ok ? 'WHOLE  ' : ack?.covers ? 'ACKED  ' : 'MISSING'} ${when}Z  ${fmt(c.wall).padStart(8)}  ${String(m.segments.length).padStart(3)} seg  ${ok ? '' : `no audio for ${fmt(c.missing)}  `}${ints ? `${ints} interruption(s)  ` : ''}${health?.engine ?? '?'}/${health?.build ?? '?'}  ${m.status}  ${m.title}  [${id}]` };
}

if (!fs.existsSync(root)) { console.error(`no captures directory at ${root}`); process.exit(2); }
// --acknowledge <cap_id> "<reason>": a person has looked at this loss and written it off.
const ackIdx = args.indexOf('--acknowledge');
if (ackIdx >= 0) {
  const ackId = args[ackIdx + 1], reason = (args[ackIdx + 2] || '').trim();
  if (!ackId || !/^cap_\d+_/.test(ackId) || !reason || reason.startsWith('--')) { console.error('usage: capture-verify.mjs --acknowledge <cap_id> "<reason>"'); process.exit(2); }
  if (!fs.existsSync(path.join(root, ackId, 'manifest.json'))) { console.error(`no capture ${ackId} in ${root}`); process.exit(2); }
  const { m } = load(ackId);
  const c = coverage(m);
  if (!m.ended_at) { console.error(`${ackId} is still open: nothing to acknowledge yet`); process.exit(2); }
  if (c.missing === 0) { console.error(`${ackId} has no stretch without audio: nothing to acknowledge`); process.exit(2); }
  const file = path.join(root, ackId, ACK_FILE);
  const ack = { capture_id: ackId, acknowledged_at: new Date().toISOString(), reason, missing_ms: c.missing, wall_ms: c.wall, gaps: c.gaps.map(([from_ms, to_ms]) => ({ from_ms, to_ms })) };
  fs.writeFileSync(file + '.tmp', JSON.stringify(ack, null, 1) + '\n');
  fs.renameSync(file + '.tmp', file);
  console.log(`acknowledged: "${m.title}" [${ackId}] — no audio for ${fmt(c.missing)} of ${fmt(c.wall)} — ${reason}`);
  console.log(`written to ${file} (delete it to take the acknowledgement back)`);
  process.exit(0);
}
// --digest [hours]: one line for the daily health digest — exit 1 if any
// recording that ENDED in the window has audio missing.
const digIdx = args.indexOf('--digest');
if (digIdx >= 0) {
  const hours = Number(args[digIdx + 1]) || 24;
  const since = Date.now() - hours * 3600_000;
  const recent = ids().map((id) => ({ id, ...load(id) })).filter((x) => (x.m.ended_at ?? x.m.started_at) >= since && x.m.status !== 'discarded');
  const holed = recent.map((x) => ({ x, c: coverage(x.m) })).filter(({ x, c }) => x.m.ended_at && c.missing >= 60_000);
  const acked = holed.filter(({ x, c }) => readAck(x.id, c)?.covers);
  const bad = holed.filter((h) => !acked.includes(h));
  const ackNote = acked.length ? `${acked.length} with an acknowledged loss (` + acked.map(({ x, c }) => `"${x.m.title}" ${fmt(c.missing)} of ${fmt(c.wall)}: ${readAck(x.id, c).reason}`).join('; ') + ')' : '';
  if (!recent.length) { console.log(`no recordings in ${hours}h`); process.exit(0); }
  if (!bad.length) { console.log(`${recent.length} recording(s) in ${hours}h, ` + (acked.length ? `none with unacknowledged missing audio; ${ackNote}` : 'all whole')); process.exit(0); }
  console.log(`${bad.length} of ${recent.length} recording(s) in ${hours}h are MISSING AUDIO: ` + bad.map(({ x, c }) => `"${x.m.title}" ${fmt(c.missing)} of ${fmt(c.wall)}`).join('; ') + (ackNote ? `; ${ackNote}` : '') + ' — node ~/code/parley/scripts/capture-verify.mjs <id>');
  process.exit(1);
}
const lastIdx = args.indexOf('--last');
if (lastIdx >= 0) {
  let bad = 0;
  for (const id of ids().slice(0, Number(args[lastIdx + 1]) || 5)) { const v = verdictLine(id); if (!v.ok) bad++; console.log(v.text); }
  process.exit(bad ? 1 : 0);
}
const id = args.find((a) => a.startsWith('cap_')) || ids()[0];
if (!id || !fs.existsSync(path.join(root, id, 'manifest.json'))) { console.error(`no capture ${id ?? ''} in ${root}`); process.exit(2); }
const { m, health, journal } = load(id);
const c = coverage(m);
console.log(`${m.title}  [${id}]`);
console.log(`started ${new Date(m.started_at).toISOString()}  ·  ${m.ended_at ? 'ended ' + new Date(m.ended_at).toISOString() : 'STILL OPEN'}  ·  status ${m.status}`);
console.log(`recorder: ${health?.engine ?? '?'} engine, build ${health?.build ?? '?'}${health?.native?.interruptions != null ? `, ${health.native.interruptions} interruption(s), ${fmt(health.native.lost_ms || 0)} without the microphone by its own count` : ''}`);
console.log(`meeting length ${fmt(c.wall)}  ·  ${m.segments.length} segments  ·  audio can cover at most ${fmt(c.wall - c.missing)}`);
if (c.gaps.length) {
  console.log(`\nNO AUDIO for ${fmt(c.missing)}:`);
  for (const [f, t] of c.gaps) console.log(`  ${fmt(f)} → ${fmt(t)}   (${fmt(t - f)})`);
} else console.log('\nno stretch without audio');
const counted = recorderCount(journal);
if (counted) console.log(`\nby the recorder's own journal: ${counted.interruptions} interruption(s), ${fmt(counted.lost)} without the microphone${counted.lost > c.missing ? ` — the ${fmt(c.missing)} above is a floor (each segment is counted as ${SEGMENT_MS / 1000} s long)` : ''}`);
const ack = c.missing ? readAck(id, c) : null;
if (ack) console.log(`\nACKNOWLEDGED ${ack.acknowledged_at}: ${ack.reason}${ack.covers ? '' : `\n  …but that covered ${fmt(ack.missing_ms)}; ${fmt(c.missing)} is missing now, so the digest reports it again`}`);
const events = journal.filter((l) => /INTERRUPTED|RESUMED|FAILED|failed|notification|running out|route change|app (background|active|foreground|inactive)|started|stopped/.test(l));
if (journal.length) {
  console.log(`\nthe recorder's journal (${journal.length} lines; turning points):`);
  for (const l of collapseAttempts(events.map((e) => e.replace(/^\S+ /, ''))).slice(0, 60)) console.log('  ' + l.slice(0, 260));
} else console.log('\nno recorder journal on the server (recorded by a build before 2026-12-09, or by the web recorder)');
// Audit rows that tell the story from the server's side.
try {
  const rows = fs.readFileSync(path.join(root, 'audit.log'), 'utf8').split('\n').filter((l) => l.includes(id)).map((l) => JSON.parse(l));
  const tell = rows.filter((r) => ['stall-warn', 'stale-heal', 'reopen', 'stop', 'recorder'].includes(r.action) || (r.action === 'health' && r.detail?.engine_state !== 'recording'));
  if (tell.length) {
    console.log('\nserver audit (turning points):');
    for (const r of tell.slice(0, 40)) console.log(`  +${fmt(r.ts - m.started_at).padStart(7)}  ${r.action}${r.detail?.engine_state ? ' ' + r.detail.engine_state : ''}${r.reason ? '  ' + String(r.reason).slice(0, 170) : ''}`);
  }
} catch { /* no audit file */ }
console.log(`\nVERDICT: ${c.missing === 0 ? 'WHOLE — every stretch of the meeting has audio' : `INCOMPLETE — ${fmt(c.missing)} of ${fmt(c.wall)} has no audio${ack?.covers ? ' (loss acknowledged)' : ''}`}`);
process.exit(c.missing === 0 ? 0 : 1);
