#!/usr/bin/env node
/**
 * Smoke suite, self-contained: starts a throwaway Parley server on a free
 * port with a throwaway PARLEY_HOME, runs the suite against it, and tears
 * everything down — including on Ctrl-C and on crash.
 *
 *   npm run smoke:isolated                 # whole suite
 *   npm run smoke:isolated -- drill-window-cache   # filter, flags pass through
 *
 * Why this exists rather than a paragraph in CONTRIBUTING telling you to
 * export three env vars by hand:
 *
 *  - The suite POSTs to /api/parley/config/<key>. Pointed at the live
 *    proxy it silently rewrites real voice settings (tts, realtime,
 *    bargeIn, commitPhrase, …). run-smoke.mjs now refuses a live target,
 *    but refusing is only half a fix — the safe path also has to be the
 *    easy one, or people route around the guard.
 *  - Hand-rolled setups leak. A backgrounded server survives the shell
 *    that started it, and `kill <pid>` misses it because the nohup'd node
 *    spawns a CHILD (redacted, 2026-08-25: two orphaned stacks, found only
 *    by `ss -ltn`). This spawns a process GROUP and kills the group.
 */
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/** Ask the OS for a free port rather than guessing one — a hardcoded
 *  port collides with a colleague's stack or a previous leaked run. */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForIsolated(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'no response';
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      const j = await r.json();
      // Not just "is it up" — assert it is the SANDBOX. If this ever
      // reports 'live' the port was already taken by the real server and
      // running here would edit production settings.
      if (j?.data_home === 'isolated') return;
      lastErr = `served /health with data_home=${JSON.stringify(j?.data_home)}`;
    } catch (e) {
      lastErr = e.message;
    }
    await new Promise(r => setTimeout(r, 300));
  }
  throw new Error(`server on :${port} never reported an isolated data_home (${lastErr})`);
}

// Compile src/ before serving it. `build/` is a prebuilt static directory
// and server.ts does NOT rebuild it, so a product change you just made is
// invisible to the browser until someone runs the build — the suite then
// grades the previous revision and reports it with total confidence. That
// silently invalidated two debugging experiments on 2026-08-25 before the
// staleness was noticed. The build is fast; running it unconditionally is
// cheaper than one wrong conclusion.
// The sharded runner (run-smoke-sharded.mjs) builds ONCE before starting its shards and sets
// PARLEY_SMOKE_PREBUILT=1: parallel builds into the same build/ race each other.
if (process.env.PARLEY_SMOKE_PREBUILT !== '1') await new Promise((resolve, reject) => {
  const b = spawn(process.execPath, [path.join(__dirname, 'build.mjs')], {
    cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'],
  });
  b.on('exit', code => code === 0 ? resolve() : reject(new Error(`build failed (${code})`)));
});

const port = await freePort();
const home = mkdtempSync(path.join(os.tmpdir(), 'parley-smoke-home-'));

// Seed a deployment config. Without one the settings endpoint answers
// every write with `no parley.config.yaml configured (set PARLEY_CONFIG)`
// — and `resetServerSettings` treats write failures as non-fatal, so the
// suite runs on whatever defaults the server booted with and the failure
// surfaces much later as a wrong-behaviour assertion. That is exactly how
// listen-local-engine failed on a sandbox (2026-08-25): it asks for
// streamingEngine='local', the write was rejected, the client stayed on
// the server engine, and the test reported the product as broken.
const config = path.join(home, 'parley.config.yaml');
copyFileSync(path.join(ROOT, 'example.parley.config.yaml'), config);

// NO REAL AGENT BEHIND THE SANDBOX (2026-10-29). PARLEY_HOME isolates the
// proxy's own files, but the proxy still forwarded to the agent on its
// default port — and the plugin serves /v1/user-settings to any loopback
// caller. A real-backend smoke run here (spoken-turn-real, pulled in by a
// name filter) PUT silenceSec=1 into redacted's ACCOUNT; for two days call
// mode sent on every one-second pause. So every outward target points at
// a port nobody listens on, the setup wizard writes inside the sandbox
// home instead of the repo .env, and verifyNoUpstream() below proves it
// before a single scenario runs.
const deadPort = await freePort();
const DEAD = `http://127.0.0.1:${deadPort}`;
const sandboxEnv = {
  ...process.env,
  PORT: String(port), PARLEY_HOME: home, PARLEY_CONFIG: config,
  PARLEY_PLATFORM_URL: DEAD, UPSTREAM_URL: DEAD,
  PARLEY_PLATFORM_TOKEN: 'smoke-isolated-no-agent', UPSTREAM_TOKEN: 'smoke-isolated-no-agent',
  PARLEY_AUDIO_BRIDGE_URL: DEAD,
  PARLEY_ENV_FILE: path.join(home, '.env'),
};

const server = spawn(
  process.execPath,
  ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'server.ts'],
  {
    cwd: ROOT,
    env: sandboxEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,        // own process group, so teardown gets the children too
  },
);
const serverLog = [];
server.stdout.on('data', d => serverLog.push(d.toString()));
server.stderr.on('data', d => serverLog.push(d.toString()));

let torndown = false;
function teardown() {
  if (torndown) return;
  torndown = true;
  try { process.kill(-server.pid, 'SIGKILL'); } catch { /* already gone */ }
  try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.on('exit', teardown);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { teardown(); process.exit(130); });
}

/** The sandbox must not be able to read any account. If the synced
 *  prefs answer, a real agent is reachable and every settings write in
 *  the suite would land on a real user. */
async function verifyNoUpstream(port) {
  let status = 0; let keys = 0;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/parley/prefs`);
    status = r.status;
    if (r.ok) keys = Object.keys((await r.json())?.settings || {}).length;
  } catch { return; }
  if (status >= 200 && status < 300) {
    throw new Error(`the sandbox reached a real agent: GET /api/parley/prefs answered ${status} with ${keys} synced setting(s). Refusing to run.`);
  }
}

try {
  await waitForIsolated(port);
  await verifyNoUpstream(port);
} catch (e) {
  console.error(`[smoke:isolated] ${e.message}`);
  console.error(serverLog.join('').split('\n').slice(-20).join('\n'));
  teardown();
  process.exit(2);
}

console.log(`[smoke:isolated] server :${port}  home ${home}`);

const runner = spawn(
  process.execPath,
  [path.join(__dirname, 'run-smoke.mjs'), ...process.argv.slice(2)],
  {
    cwd: ROOT,
    env: { ...process.env, SMOKE_URL: `http://127.0.0.1:${port}`, SMOKE_ISOLATED: '1' },
    stdio: 'inherit',
  },
);
runner.on('exit', (code, signal) => {
  teardown();
  process.exit(signal ? 130 : (code ?? 1));
});
