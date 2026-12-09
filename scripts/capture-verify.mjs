#!/usr/bin/env node
// Did a recording capture the whole meeting? A verdict from what the
// SERVER holds — the segment ledger, the phone's health reports and the
// native recorder's journal — not from what the app showed.
//
//   node scripts/capture-verify.mjs            # the latest capture
//   node scripts/capture-verify.mjs <cap_id>   # a specific one
//   node scripts/capture-verify.mjs --last 5   # a one-line verdict for each
//
// Exit 0 = whole (no stretch without audio longer than 10 s beyond a
// segment), 1 = audio missing, 2 = no such capture.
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
function verdictLine(id) {
  const { m, health, journal } = load(id);
  const c = coverage(m);
  const when = new Date(m.started_at).toISOString().slice(0, 16).replace('T', ' ');
  const ok = c.missing === 0;
  const ints = journal.filter((l) => /INTERRUPTED: /.test(l)).length;
  return { ok, text: `${ok ? 'WHOLE  ' : 'MISSING'} ${when}Z  ${fmt(c.wall).padStart(8)}  ${String(m.segments.length).padStart(3)} seg  ${ok ? '' : `no audio for ${fmt(c.missing)}  `}${ints ? `${ints} interruption(s)  ` : ''}${health?.engine ?? '?'}/${health?.build ?? '?'}  ${m.status}  ${m.title}  [${id}]` };
}

if (!fs.existsSync(root)) { console.error(`no captures directory at ${root}`); process.exit(2); }
// --digest [hours]: one line for the daily health digest — exit 1 if any
// recording that ENDED in the window has audio missing.
const digIdx = args.indexOf('--digest');
if (digIdx >= 0) {
  const hours = Number(args[digIdx + 1]) || 24;
  const since = Date.now() - hours * 3600_000;
  const recent = ids().map((id) => ({ id, ...load(id) })).filter((x) => (x.m.ended_at ?? x.m.started_at) >= since && x.m.status !== 'discarded');
  const bad = recent.map((x) => ({ x, c: coverage(x.m) })).filter(({ x, c }) => x.m.ended_at && c.missing >= 60_000);
  if (!recent.length) { console.log(`no recordings in ${hours}h`); process.exit(0); }
  if (!bad.length) { console.log(`${recent.length} recording(s) in ${hours}h, all whole`); process.exit(0); }
  console.log(`${bad.length} of ${recent.length} recording(s) in ${hours}h are MISSING AUDIO: ` + bad.map(({ x, c }) => `"${x.m.title}" ${fmt(c.missing)} of ${fmt(c.wall)}`).join('; ') + ' — node ~/code/parley/scripts/capture-verify.mjs <id>');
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
const events = journal.filter((l) => /INTERRUPTED|RESUMED|FAILED|failed|notification|running out|route change|app (background|active|foreground|inactive)|started|stopped/.test(l));
if (journal.length) {
  console.log(`\nthe recorder's journal (${journal.length} lines; turning points):`);
  for (const l of events.slice(0, 60)) console.log('  ' + l.replace(/^\S+ /, '').slice(0, 260));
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
console.log(`\nVERDICT: ${c.missing === 0 ? 'WHOLE — every stretch of the meeting has audio' : `INCOMPLETE — ${fmt(c.missing)} of ${fmt(c.wall)} has no audio`}`);
process.exit(c.missing === 0 ? 0 : 1);
