#!/usr/bin/env node
// Summarise what the responsiveness watch (src/perfWatch.ts) reported from
// real browsers: /tmp/parley-debug-$USER/perf-*.log (JSON lines).
//
//   node scripts/perf-report.mjs                 # last 24 h, full report
//   node scripts/perf-report.mjs --hours 72
//   node scripts/perf-report.mjs --digest        # one line + exit code (0 ok, 1 warn) for health-parley.sh
//   node scripts/perf-report.mjs --dir <path>
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const dir = opt('--dir', path.join(os.tmpdir(), `parley-debug-${os.userInfo().username}`));
const hours = Number(opt('--hours', 24));
const digest = args.includes('--digest');
const since = Date.now() - hours * 3600_000;

const recs = [];
if (fs.existsSync(dir)) {
  for (const f of fs.readdirSync(dir)) {
    if (!f.startsWith('perf-') || !f.endsWith('.log')) continue;
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); if (Date.parse(r.at) >= since) recs.push(r); } catch { /* torn line */ }
    }
  }
}
const by = (kind) => recs.filter((r) => r.kind === kind);
const frames = by('long-frame'), inputs = by('slow-input'), yanks = by('scroll-yank');
const q = (xs, p) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const quiet = (r) => { const e = r.ctx?.envelopes5s || {}; return !Object.keys(e).some((k) => /reply_delta|activity|tool|status|typing/.test(k) && !/replay/.test(k)); };

// cause attribution for long frames: the top script, or "unattributed"
const causes = new Map();
for (const f of frames) {
  const top = f.scripts?.[0];
  const key = (!top || f.scriptMs < f.ms * 0.4) ? `unattributed (outside this page: other tab in the process, extension, GC)` : `${top.src}${top.fn ? ' ' + top.fn : ''} via ${String(top.via).slice(0, 50)}`;
  const c = causes.get(key) || { n: 0, ms: 0 }; c.n++; c.ms += f.ms; causes.set(key, c);
}
const topCauses = [...causes].sort((a, b) => b[1].ms - a[1].ms);

if (digest) {
  if (!recs.length) { console.log(`no slow frames, slow keystrokes or scroll yanks reported by any browser in ${hours}h`); process.exit(0); }
  const worstKey = inputs.length ? Math.max(...inputs.map((i) => i.ms)) : 0;
  const quietInputs = inputs.filter(quiet).length;
  const parts = [`${inputs.length} slow keystrokes (worst ${worstKey} ms, ${quietInputs} with the agent silent)`, `${frames.length} long frames`, `${yanks.length} scroll yanks`];
  if (topCauses[0]) parts.push(`top cause: ${topCauses[0][0].slice(0, 90)}`);
  console.log(parts.join(' · ') + ' — node ~/code/parley/scripts/perf-report.mjs');
  process.exit(yanks.length > 0 || inputs.length >= 10 ? 1 : 0);
}

console.log(`Responsiveness watch — last ${hours} h — ${dir}`);
console.log(`${recs.length} records from ${new Set(recs.map((r) => r.tab)).size} tab(s): ${inputs.length} slow inputs, ${frames.length} long frames, ${yanks.length} scroll yanks\n`);
if (inputs.length) {
  console.log(`SLOW INPUTS (≥104 ms to next paint): p50 ${q(inputs.map((i) => i.ms), 0.5)} ms, p90 ${q(inputs.map((i) => i.ms), 0.9)} ms, worst ${Math.max(...inputs.map((i) => i.ms))} ms`);
  console.log(`  waiting for the main thread: p50 ${q(inputs.map((i) => i.waitedMs), 0.5)} ms, p90 ${q(inputs.map((i) => i.waitedMs), 0.9)} ms · in handlers: p50 ${q(inputs.map((i) => i.handlersMs), 0.5)} ms, p90 ${q(inputs.map((i) => i.handlersMs), 0.9)} ms`);
  console.log(`  ${inputs.filter(quiet).length}/${inputs.length} happened with NO agent activity in the previous 5 s; ${inputs.filter((i) => i.ctx?.hidden).length} in a hidden tab`);
  const tgt = new Map(); for (const i of inputs) tgt.set(`${i.event} ${i.target}`, (tgt.get(`${i.event} ${i.target}`) || 0) + 1);
  console.log('  by event/target: ' + [...tgt].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => `${k} ×${n}`).join(', '));
}
if (frames.length) {
  console.log(`\nLONG FRAMES (≥120 ms): ${frames.length}, worst ${Math.max(...frames.map((f) => f.ms))} ms; ${frames.filter(quiet).length} with the agent silent`);
  for (const [k, c] of topCauses.slice(0, 10)) console.log(`  ${String(Math.round(c.ms)).padStart(7)} ms  ×${String(c.n).padStart(3)}  ${k}`);
}
if (yanks.length) {
  console.log(`\nSCROLL YANKS: ${yanks.length}`);
  const st = new Map(); for (const y of yanks) { const k = (y.stack || []).slice(0, 3).join('  ←  '); st.set(k, (st.get(k) || 0) + 1); }
  for (const [k, n] of [...st].sort((a, b) => b[1] - a[1]).slice(0, 6)) console.log(`  ×${n}  ${k}`);
}
const ctxs = recs.map((r) => r.ctx).filter(Boolean);
if (ctxs.length) {
  const num = (k) => ctxs.map((c) => c[k]).filter((v) => typeof v === 'number');
  console.log(`\nCONTEXT when slow: rows p50 ${q(num('rows'), 0.5)} max ${Math.max(0, ...num('rows'))} · DOM nodes p50 ${q(num('domNodes'), 0.5)} max ${Math.max(0, ...num('domNodes'))} · tab age p50 ${q(num('tabAgeMin'), 0.5)} min max ${Math.max(0, ...num('tabAgeMin'))} min · other Parley tabs p50 ${q(num('peers'), 0.5)} max ${Math.max(0, ...num('peers'))} · heap max ${Math.max(0, ...num('heapMB'))} MB · composer length max ${Math.max(0, ...num('composerLen'))}`);
  const builds = new Map(); for (const c of ctxs) builds.set(c.build || '?', (builds.get(c.build || '?') || 0) + 1);
  console.log('  builds: ' + [...builds].map(([b, n]) => `${b} ×${n}`).join(', '));
}
if (!recs.length) console.log('Nothing reported. Either nothing was slow, or no browser is running a build with the watch (reload the tab).');
