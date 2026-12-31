// The proxy's request-level guards, against the real server.ts on an ephemeral
// port with a throwaway PARLEY_HOME (as scripts/run-smoke-isolated.mjs boots it):
//
//   * the static handler serves the web app's public files and nothing else
//     (2026-12-20: GET /.env answered 200 with every key; review finding 9:
//     distributions/hermes-box/box2.env would have been baked into the image and served);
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
    ['distributions/hermes-box/box2.env', 'OPENAI_API_KEY=planted\n']] as const) {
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
    '/package-lock.json', '/distributions/hermes-box/box2.env', '/distributions/hermes-box/box.env.example',
    '/distributions/hermes-box/compose.yaml', '/distributions/hermes-box/Dockerfile',
    '/distributions/parley/compose.yaml', '/distributions/common/Dockerfile',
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

// ── CSRF (review findings 2/3) ────────────────────────────────────────

async function post(p: string, body: string | undefined, headers: Record<string, string>, method = 'POST'): Promise<number> {
  const r = await fetch(base + p, { method, body, headers });
  await r.arrayBuffer();
  return r.status;
}
const LOG = JSON.stringify({ sid: 'csrf-test', lines: [] });      // POST /api/debug/logs → 204, harmless

test('csrf: a cross-origin text/plain POST (no preflight in a browser) is refused', async () => {
  assert.equal(await post('/api/debug/logs', LOG, { 'content-type': 'text/plain;charset=UTF-8', origin: 'https://evil.example' }), 403);
  assert.equal(await post('/api/parley/setup/memory', '{"option_id":"server","reindex":"rebuild"}',
    { 'content-type': 'text/plain', origin: 'https://evil.example' }), 403);
  assert.equal(await post('/api/parley/backup/destinations', '{"kind":"s3"}',
    { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example' }), 403);
});

test('csrf: a cross-origin request is refused whatever its body type or method', async () => {
  const evil = { origin: 'https://evil.example' };
  assert.equal(await post('/api/debug/logs', LOG, { 'content-type': 'application/json', ...evil }), 403);
  assert.equal(await post('/api/parley/upload', 'file bytes', { 'content-type': 'text/plain', ...evil }), 403);
  assert.equal(await post('/api/parley/captures/abc/segments/0', 'audio', { 'content-type': 'audio/webm', ...evil }), 403);
  assert.equal(await post('/api/parley/sessions/abc', undefined, evil, 'DELETE'), 403);
  assert.equal(await post('/api/parley/prefs/x', '{}', { 'content-type': 'application/json', ...evil }, 'PUT'), 403);
  assert.equal(await post('/api/debug/logs', LOG, { 'content-type': 'application/json', origin: 'null' }), 403);
  assert.equal(await post('/api/debug/logs', LOG, { 'content-type': 'application/json', referer: 'https://evil.example/page' }), 403);
  assert.equal(await post('/api/rtc/offer', '{}', { 'content-type': 'application/json', ...evil }), 403);
  assert.equal(await post('/api/debug/logs', LOG, { 'content-type': 'application/json', origin: 'capacitor://localhost' }), 403, 'the retired app shell origin');
});

test('csrf: a JSON route takes only JSON, even from the page itself or a non-browser client', async () => {
  const own = { origin: base };
  assert.equal(await post('/api/debug/logs', LOG, { 'content-type': 'text/plain', ...own }), 415);
  assert.equal(await post('/api/debug/logs', LOG, { 'content-type': 'multipart/form-data; boundary=x' }), 415);
  assert.equal(await post('/api/debug/logs', LOG, {}), 415, 'a body with no type');
});

test('csrf: the app, the native app, loopback tools and fronts keep working', async () => {
  const json = { 'content-type': 'application/json' };
  assert.equal(await post('/api/debug/logs', LOG, { ...json, origin: base }), 204, 'the PWA (same origin)');
  assert.equal(await post('/api/debug/logs', LOG, { ...json, origin: base, 'sec-fetch-site': 'same-origin' }), 204);
  assert.equal(await post('/api/debug/logs', LOG, { ...json, referer: `${base}/?debug=1` }), 204, 'Referer only');
  assert.equal(await post('/api/debug/logs', LOG, json), 204, 'no Origin: URLSession, the bridge, the plugin, curl');
  assert.equal(await post('/api/debug/logs', LOG, { 'content-type': 'application/json; charset=utf-8' }), 204);
  assert.equal(await post('/api/debug/logs', LOG, { ...json, origin: 'https://box.your-tailnet.ts.net', 'x-forwarded-host': 'box.your-tailnet.ts.net' }), 204,
    'behind tailscale serve / a TLS front');
  assert.equal(await post('/api/debug/logs', LOG, { ...json, origin: 'https://box.example.ts.net' }), 204, 'PARLEY_TRUSTED_ORIGINS');
  // Bodiless state changes need no type; raw-body routes take any type.
  assert.notEqual(await post('/api/parley/sessions/does-not-exist', undefined, { origin: base }, 'DELETE'), 403);
  const up = await post('/api/parley/upload', 'plain text file', { 'content-type': 'text/plain', origin: base });
  assert.ok(up !== 403 && up !== 415, `an uploaded text file is not refused by the guard (${up})`);
  const tr = await post('/transcribe', 'RIFF', { 'content-type': 'audio/wav' });
  assert.ok(tr !== 403 && tr !== 415, `transcribe (${tr})`);
});

test('csrf: a WebSocket from another site is refused at the handshake', async () => {
  const port = new URL(base).port;
  const status = await new Promise<string>((resolve) => {
    const s = net.connect(Number(port), '127.0.0.1', () => {
      s.write('GET /ws/zeroclaw HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: https://evil.example\r\n\r\n');
    });
    let buf = '';
    s.on('data', (d) => { buf += d; });
    s.on('close', () => resolve(buf.split('\r\n')[0] || ''));
    s.on('error', () => resolve(buf.split('\r\n')[0] || 'error'));
    setTimeout(() => { s.destroy(); }, 3000);
  });
  assert.match(status, /403/);
});
