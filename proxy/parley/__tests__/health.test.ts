/**
 * Health proxy routes — docs/ABSTRACT_AGENT_PROTOCOL.md "Optional health extension".
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import { startRig } from './proxy-harness.ts';

const CHECK = { id: 'agent', name: 'agent health', worst: 'FAIL', last_run_at: '2026-09-05T07:11:34+00:00',
  report: '🔴 agent health\nFAIL a — b\n', can_run: true, counts: { fail: 1, warn: 0, ok: 0 } };
const RO = { ...CHECK, id: 'parley', name: 'parley health', can_run: false };

test('health — list forwards, run re-runs, read-only rejected, 404 propagates', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.setHealth([structuredClone(CHECK), structuredClone(RO)]);
    const list = await fetch(`${rig.proxyUrl}/api/parley/health`);
    assert.equal(list.status, 200);
    assert.equal((await list.json()).data.length, 2);
    const run = await fetch(`${rig.proxyUrl}/api/parley/health/agent/run`, { method: 'POST' });
    assert.equal(run.status, 200);
    assert.equal((await run.json()).worst, 'OK');
    assert.equal(rig.fakeAgent.lastHealthRun, 'agent');
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/health/parley/run`, { method: 'POST' })).status, 400);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/health/${encodeURIComponent('../x')}/run`, { method: 'POST' })).status, 400);
    rig.fakeAgent.setHealth(null);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/health`)).status, 404);
  } finally { await rig.stop(); }
});

// Integrations flows: thin pass-through; the redirect origin is DERIVED by the
// proxy (never the client's word); the callback page the provider redirects to.
test('health — integration flows: CSRF, derived origin, callback page', async () => {
  const rig = await startRig();
  const post = (path: string, headers: Record<string, string> = {}, body = '{}') =>
    fetch(`${rig.proxyUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
  try {
    rig.fakeAgent.setHealth([structuredClone(CHECK)]);
    const cat = await fetch(`${rig.proxyUrl}/api/parley/health/catalog`);
    assert.equal(cat.status, 200);
    assert.equal((await cat.json()).data[0].provider, 'linear');
    const own = new URL(rig.proxyUrl).origin;

    // Cross-site: a foreign page's POST is refused by the real CSRF rule; a simple body type too.
    assert.equal((await post('/api/parley/health/int-mcp-attio/actions/connect', { origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('/api/parley/health/catalog/mcp-by-url/add', { origin: 'https://evil.example' })).status, 403);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/health/catalog/mcp-by-url/add`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"env":{}}' })).status, 415);

    // Same-origin page: the origin forwarded is this proxy's own, whatever the body says.
    rig.fakeAgent.lastHealthFlowBody = null;
    const act = await post('/api/parley/health/int-mcp-attio/actions/connect', { origin: own }, JSON.stringify({ origin: 'https://attacker.example' }));
    assert.equal(act.status, 202);
    assert.equal((await act.json()).authorization_url, 'https://provider.example/authorize?state=good');
    assert.equal(rig.fakeAgent.lastHealthFlowBody?.route, 'action:int-mcp-attio/connect');
    assert.equal(rig.fakeAgent.lastHealthFlowBody?.body.origin, own);

    // A spoofed X-Forwarded-Host only counts from a loopback peer (a TLS front on this
    // machine). The rig IS loopback, so here the front is believed — and then the
    // browser Origin must match it exactly, scheme included.
    rig.fakeAgent.lastHealthFlowBody = null;
    assert.equal((await post('/api/parley/health/int-mcp-attio/actions/connect',
      { origin: 'https://attacker.example', 'x-forwarded-host': 'parley.example.ts.net', 'x-forwarded-proto': 'https' })).status, 403);
    const fronted = await post('/api/parley/health/int-mcp-attio/actions/connect',
      { origin: 'https://parley.example.ts.net', 'x-forwarded-host': 'parley.example.ts.net', 'x-forwarded-proto': 'https' });
    assert.equal(fronted.status, 202);
    assert.equal(rig.fakeAgent.lastHealthFlowBody?.body.origin, 'https://parley.example.ts.net');
    // Scheme downgrade: an http Origin for an https front is refused before the agent is asked.
    rig.fakeAgent.lastHealthFlowBody = null;
    const down = await post('/api/parley/health/int-mcp-attio/actions/connect',
      { origin: 'http://parley.example.ts.net', 'x-forwarded-host': 'parley.example.ts.net', 'x-forwarded-proto': 'https' });
    assert.equal(down.status, 400);
    assert.match((await down.json()).error.message, /not this Parley's own address/);
    assert.equal(rig.fakeAgent.lastHealthFlowBody, null);
    // Plain http to a non-loopback host: refused (https only, except this machine).
    const plain = await post('/api/parley/health/int-mcp-attio/actions/connect',
      { 'x-forwarded-host': 'parley.lan:3001', 'x-forwarded-proto': 'http' });
    assert.equal(plain.status, 400);
    assert.match((await plain.json()).error.message, /https/);

    // Add: no origin forwarded at all (a client-sent one is dropped).
    const add = await post('/api/parley/health/catalog/linear/add', {}, JSON.stringify({ env: { A: '1' }, origin: 'https://attacker.example' }));
    assert.equal(add.status, 202);
    assert.equal(rig.fakeAgent.lastHealthFlowBody?.body.env.A, '1');
    assert.equal(rig.fakeAgent.lastHealthFlowBody?.body.origin, undefined);

    const custom = await post('/api/parley/health/custom', {}, JSON.stringify({ name: 'li', label: 'LinkedIn', status_command: 'true' }));
    assert.equal(custom.status, 201);
    assert.equal((await custom.json()).id, 'int-custom-li');
    assert.equal(rig.fakeAgent.lastHealthFlowBody?.route, 'custom');
    const bad = await fetch(`${rig.proxyUrl}/api/parley/health/int-mcp-attio/actions/nope`, { method: 'POST' });
    assert.equal(bad.status, 400);                      // upstream status kept
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/health/flows/f-1`)).status, 200);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/health/flows/gone`)).status, 404);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/health/flows/f-1/cancel`, { method: 'POST' })).status, 200);
    // Traversal and malformed escapes: 400 at the proxy, the agent never asked.
    // (raw requests: fetch itself would normalise %2e%2e before sending)
    const raw = (method: string, path: string) => new Promise<number>((resolve, reject) => {
      const u = new URL(rig.proxyUrl);
      const r = http.request({ host: u.hostname, port: u.port, method, path, headers: method === 'POST' ? { 'content-type': 'application/json', 'content-length': '2' } : {} },
        (res) => { res.resume(); resolve(res.statusCode || 0); });
      r.on('error', reject);
      r.end(method === 'POST' ? '{}' : undefined);
    });
    // (the rig normalises dot segments in its own URL parsing, unlike server.ts, which
    // matches the raw path: '..' is pinned at the handler below and through the real
    // server in the integrations e2e)
    for (const seg of ['%ZZ', '%E0%A4%A']) {
      assert.equal(await raw('GET', `/api/parley/health/flows/${seg}`), 400, seg);
      assert.equal(await raw('POST', `/api/parley/health/flows/${seg}/cancel`), 400, seg);
      assert.equal(await raw('GET', `/api/parley/integrations/oauth/callback/${seg}?state=good`), 400, seg);
    }
    const { handleParleyHealthFlow, handleParleyOAuthCallback, healthSegment } = await import('../health.ts');
    const fakeRes = () => { const r: any = { status: 0, writeHead(st: number) { r.status = st; }, end() {} }; return r; };
    for (const seg of ['..', '.', healthSegment('%2e%2e'), healthSegment('%2E')]) {
      const r1 = fakeRes(); await handleParleyHealthFlow({}, r1, seg, false); assert.equal(r1.status, 400, seg);
      const r2 = fakeRes(); await handleParleyHealthFlow({}, r2, seg, true); assert.equal(r2.status, 400, seg);
      const r3 = fakeRes(); await handleParleyOAuthCallback({ url: '/x?state=good' }, r3, seg); assert.equal(r3.status, 400, seg);
    }
    assert.equal(healthSegment('%ZZ'), '');
    assert.equal(rig.fakeAgent.lastOAuthCallback, null);

    const ok = await fetch(`${rig.proxyUrl}/api/parley/integrations/oauth/callback/attio?code=abc&state=good`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type') || '', /text\/html/);
    assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(ok.headers.get('x-frame-options'), 'DENY');
    assert.match(ok.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    const okHtml = await ok.text();
    assert.match(okHtml, /Signed in/);
    assert.doesNotMatch(okHtml, /postMessage|<script/);     // nothing posted to any other window
    assert.deepEqual(rig.fakeAgent.lastOAuthCallback, { server: 'attio', query: { code: 'abc', state: 'good' } });
    const expired = await fetch(`${rig.proxyUrl}/api/parley/integrations/oauth/callback/attio?code=abc&state=stale`);
    assert.equal(expired.status, 400);
    assert.match(await expired.text(), /expired/);
    const evil = await fetch(`${rig.proxyUrl}/api/parley/integrations/oauth/callback/${encodeURIComponent('<x>')}?state=good`);
    assert.equal(evil.status, 400);
    assert.doesNotMatch(await evil.text(), /<x>/);
  } finally { await rig.stop(); }
});

test('health — oauthRedirectOrigin ignores X-Forwarded-* from a non-loopback peer', async () => {
  const { oauthRedirectOrigin } = await import('../health.ts');
  const req = (peer: string, headers: Record<string, string>, encrypted = false) => ({ socket: { remoteAddress: peer, encrypted }, headers });
  // A tailnet peer talking straight to the proxy cannot name the redirect host.
  assert.deepEqual(oauthRedirectOrigin(req('100.64.0.7', { host: 'parley.example.ts.net:3001', 'x-forwarded-host': 'attacker.example', 'x-forwarded-proto': 'https' }, true)),
    { origin: 'https://parley.example.ts.net:3001' });
  assert.ok('error' in oauthRedirectOrigin(req('100.64.0.7', { host: 'parley.example.ts.net:3001', origin: 'https://attacker.example' }, true)));
  // Plain http straight to a tailnet address: refused.
  assert.ok('error' in oauthRedirectOrigin(req('100.64.0.7', { host: '100.64.0.1:3001' })));
  // Loopback over http: allowed (this machine).
  assert.deepEqual(oauthRedirectOrigin(req('127.0.0.1', { host: '127.0.0.1:3001', origin: 'http://127.0.0.1:3001' })), { origin: 'http://127.0.0.1:3001' });
  // Multi-hop forwarded headers: the value the NEAREST front added (rightmost) — a
  // client-sent guess that an appending front kept on the left is ignored.
  assert.deepEqual(oauthRedirectOrigin(req('127.0.0.1', { host: '127.0.0.1:3001', 'x-forwarded-host': 'attacker.example, parley.example.ts.net', 'x-forwarded-proto': 'http, https' })),
    { origin: 'https://parley.example.ts.net' });
  // Only a bare origin counts: query, fragment, userinfo (even empty), path, odd characters.
  for (const bad of ['https://parley.example.ts.net?x=1', 'https://parley.example.ts.net#h', 'https://:pw' + '@parley.example.ts.net',
    'https://' + '@parley.example.ts.net', 'https://parley.example.ts.net/p', 'https://parley.example.ts.net\\@evil.example']) {
    assert.ok('error' in oauthRedirectOrigin(req('127.0.0.1', { host: 'parley.example.ts.net', 'x-forwarded-proto': 'https', origin: bad })), bad);
  }
  assert.ok('error' in oauthRedirectOrigin(req('127.0.0.1', { host: 'parley.example.ts.net?x', 'x-forwarded-proto': 'https' })));
  // NEW-3: an explicit default port is the same origin (canonical compare), and IPv6 is canonicalised.
  assert.deepEqual(oauthRedirectOrigin(req('127.0.0.1', { host: '127.0.0.1:3001', 'x-forwarded-host': 'parley.example.ts.net:443', 'x-forwarded-proto': 'https', origin: 'https://parley.example.ts.net' })),
    { origin: 'https://parley.example.ts.net' });
  assert.deepEqual(oauthRedirectOrigin(req('100.64.0.7', { host: 'parley.example.ts.net:443', origin: 'https://parley.example.ts.net' }, true)),
    { origin: 'https://parley.example.ts.net' });
  assert.deepEqual(oauthRedirectOrigin(req('127.0.0.1', { host: '127.0.0.1:80', origin: 'http://127.0.0.1' })), { origin: 'http://127.0.0.1' });
  assert.deepEqual(oauthRedirectOrigin(req('127.0.0.1', { host: '[0:0:0:0:0:0:0:1]:3001', origin: 'http://[::1]:3001' })), { origin: 'http://[::1]:3001' });
  assert.ok('error' in oauthRedirectOrigin(req('127.0.0.1', { host: 'parley.example.ts.net:', 'x-forwarded-proto': 'https' })));
  process.env.PARLEY_TRUSTED_ORIGINS = 'https://parley.example.com:443';
  try {
    assert.deepEqual(oauthRedirectOrigin(req('100.64.0.7', { host: 'internal:3001', origin: 'https://parley.example.com' }, true)), { origin: 'https://parley.example.com' });
  } finally { delete process.env.PARLEY_TRUSTED_ORIGINS; }
  process.env.PARLEY_TRUSTED_ORIGINS = 'https://:pw' + '@evil.example,https://evil.example?x';
  try {
    assert.ok('error' in oauthRedirectOrigin(req('100.64.0.7', { host: 'internal:3001', origin: 'https://evil.example' }, true)));
  } finally { delete process.env.PARLEY_TRUSTED_ORIGINS; }
  // A front that rewrites Host: PARLEY_TRUSTED_ORIGINS names the browser's origin.
  process.env.PARLEY_TRUSTED_ORIGINS = 'https://parley.example.com';
  try {
    assert.deepEqual(oauthRedirectOrigin(req('100.64.0.7', { host: 'internal:3001', origin: 'https://parley.example.com' }, true)), { origin: 'https://parley.example.com' });
  } finally { delete process.env.PARLEY_TRUSTED_ORIGINS; }
  // The old native shells: the origin is the host they reached.
  assert.deepEqual(oauthRedirectOrigin(req('100.64.0.7', { host: 'parley.example.ts.net', origin: 'capacitor://localhost' }, true)), { origin: 'https://parley.example.ts.net' });
});
