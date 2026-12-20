// The proxy's request-level guards, against the real server.ts on an ephemeral
// port with a throwaway PARLEY_HOME (as scripts/run-smoke-isolated.mjs boots it):
//
//   * the static handler serves the web app's public files and nothing else
//     (2026-12-20: GET /.env answered 200 with every key; review finding 9:
//     docker/box2.env would have been baked into the image and served);
//   * CSRF: state-changing requests from another origin, or with a body type a
//     browser can send cross-origin without a preflight, are refused, while the
//     app's own requests and non-browser clients (no Origin) keep working.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, copyFileSync, existsSync, writeFileSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

let server: ChildProcess | null = null;
let base = '';
let home = '';
const planted: string[] = [];
const log: string[] = [];

before(async () => {
  home = mkdtempSync(path.join(os.tmpdir(), 'parley-guards-'));
  const config = path.join(home, 'parley.config.yaml');
  copyFileSync(path.join(ROOT, 'example.parley.config.yaml'), config);
  // Private files the handler must refuse even when they exist in the checkout.
  for (const [rel, body] of [['.env', 'SECRET_KEY=planted\n'], ['parley.config.yaml', 'x: 1\n'],
    ['docker/box2.env', 'OPENAI_API_KEY=planted\n']] as const) {
    const p = path.join(ROOT, rel);
    if (!existsSync(p)) { writeFileSync(p, body); planted.push(p); }
  }
  const port = await freePort();
  const dead = `http://127.0.0.1:${await freePort()}`;
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', 'server.ts'], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', PARLEY_HOME: home, PARLEY_CONFIG: config,
      PARLEY_PLATFORM_URL: dead, UPSTREAM_URL: dead, PARLEY_AUDIO_BRIDGE_URL: dead,
      PARLEY_PLATFORM_TOKEN: 'guards-test', UPSTREAM_TOKEN: 'guards-test', PARLEY_ENV_FILE: path.join(home, '.env'),
      PARLEY_TRUSTED_ORIGINS: 'https://box.example.ts.net',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  server.stdout!.on('data', (d) => log.push(String(d)));
  server.stderr!.on('data', (d) => log.push(String(d)));
  const deadline = Date.now() + 30_000;
  for (;;) {
    try { if ((await fetch(`${base}/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('server did not start:\n' + log.join('').slice(-2000));
    await new Promise((r) => setTimeout(r, 200));
  }
});

after(() => {
  if (server?.pid) { try { process.kill(-server.pid, 'SIGKILL'); } catch { /* gone */ } }
  for (const p of planted) { try { unlinkSync(p); } catch { /* gone */ } }
  rmSync(home, { recursive: true, force: true });
});

// ── static files ──────────────────────────────────────────────────────

test('static: private files in the checkout are 404', async () => {
  for (const p of ['/.env', '/.git/config', '/.git/HEAD', '/parley.config.yaml', '/server.ts', '/package.json',
    '/package-lock.json', '/docker/box2.env', '/docker/box.env.example', '/docker/compose.yaml', '/docker/Dockerfile',
    '/backends/hermes/plugin/plugin.yaml', '/proxy/parley/backup.ts', '/test/server-http-guards.test.ts',
    '/scripts/build.mjs', '/README.md', '/src/main.ts', '/styles/../.env', '/%2e%2e/etc/passwd', '/assets/.hidden',
    '/example.parley.config.yaml', '/.env.example']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 404, `${p} answered ${r.status}`);
    const body = await r.text();
    assert.doesNotMatch(body, /planted/, p);
  }
});

test('static: the web app\'s public files are served', async () => {
  for (const [p, type] of [['/', 'text/html'], ['/index.html', 'text/html'], ['/styles/app.css', 'text/css'],
    ['/manifest.json', 'application/json'], ['/sw.js', 'application/javascript'], ['/assets/icon.svg', 'image/svg+xml']]) {
    const r = await fetch(base + p);
    assert.equal(r.status, 200, `${p} answered ${r.status}`);
    assert.ok((r.headers.get('content-type') || '').startsWith(type), p);
    await r.arrayBuffer();
  }
});
