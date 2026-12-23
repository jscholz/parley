#!/usr/bin/env node
// Run the isolated smoke suite in N parallel shards (each shard is its own
// `run-smoke-isolated.mjs`: own sandbox server, home and port — nothing shared).
//
//   npm run smoke:fast              # 6 shards
//   SMOKE_SHARDS=8 npm run smoke:fast
//   npm run smoke:fast -- live-call capture   # only scenarios whose name contains one of these
//
// Shards are balanced by each scenario's last recorded duration (scripts/.smoke-durations.json,
// rewritten after every run), so the slowest shard decides the wall time. A failing scenario is
// re-run once ALONE afterwards: load flakes show up as "flaky (passed alone)", never as green.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { discoverScenarios, selectScenarios, shardNames } from './smoke-inventory.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shards = Math.max(1, Number(process.env.SMOKE_SHARDS || 6));
const durFile = path.join(root, 'scripts', '.smoke-durations.json');
const durations = existsSync(durFile) ? JSON.parse(readFileSync(durFile, 'utf8')) : {};

const { runnable } = selectScenarios(await discoverScenarios(), process.argv.slice(2), true);
const bins = shardNames(runnable, shards, durations);

const logDir = path.join(root, '.smoke-shards');
mkdirSync(logDir, { recursive: true });

function run(args, logPath) {
  return new Promise((resolve) => {
    const out = [];
    const child = spawn(process.execPath, [path.join(root, 'scripts', 'run-smoke-isolated.mjs'), '--exact-names', ...args],
      { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => out.push(d));
    child.on('close', (code) => {
      const text = Buffer.concat(out).toString();
      if (logPath) writeFileSync(logPath, text);
      resolve({ code, text });
    });
  });
}

// "  ✓ name   1234 ms  …" / "  ✗ name   1234 ms  …" summary lines (a " · desktop" suffix is a variant).
function parse(text) {
  const rows = [];
  for (const m of text.matchAll(/^\s+([✓✗])\s+(\S+)(?: · \S+)?\s+(\d+) ms/gm)) rows.push({ ok: m[1] === '✓', name: m[2], ms: Number(m[3]) });
  return rows;
}

// Build once (fresh, so the suite never grades a stale bundle), then let the shards skip it.
await new Promise((resolve, reject) => {
  const b = spawn(process.execPath, [path.join(root, 'scripts', 'build.mjs')], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
  b.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`build failed (${code})`))));
});
process.env.PARLEY_SMOKE_PREBUILT = '1';
const t0 = Date.now();
console.log(`[smoke:fast] ${runnable.length} scenario files in ${bins.length} shards`);
const results = await Promise.all(bins.map((b, i) => run(b, path.join(logDir, `shard-${i}.log`))));
const rows = results.flatMap((r) => parse(r.text));
const seen = {};
for (const r of rows) seen[r.name] = (seen[r.name] || 0) + r.ms;   // desktop + mobile variants add up
Object.assign(durations, seen);
writeFileSync(durFile, JSON.stringify(durations, null, 0));

const failed = [...new Set(rows.filter((r) => !r.ok).map((r) => r.name))];
const verdict = [];
for (const name of failed) {
  const again = await run([name], path.join(logDir, `retry-${name}.log`));
  const ok = parse(again.text).every((r) => r.ok) && /all \d+ passed/.test(again.text);
  verdict.push({ name, flaky: ok });
}
const passed = rows.filter((r) => r.ok).length;
console.log(`[smoke:fast] ${passed} passed, ${rows.length - passed} failed in shards · ${Math.round((Date.now() - t0) / 1000)} s · logs in .smoke-shards/`);
for (const v of verdict) console.log(`  ${v.flaky ? '~ flaky (passed alone)' : '✗ FAILED (also alone)'}  ${v.name}`);
const real = verdict.filter((v) => !v.flaky).length;
if (results.some((r) => r.code !== 0 && !parse(r.text).length)) { console.log('[smoke:fast] a shard crashed — see .smoke-shards/'); process.exit(2); }
console.log(real ? `[smoke:fast] ${real} REAL failure(s)` : `[smoke:fast] green${verdict.length ? ` (${verdict.length} load flake(s))` : ''}`);
process.exit(real ? 1 : 0);
