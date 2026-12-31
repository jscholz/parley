// The plugin requires the bearer token on every /v1/push, /v1/unread,
// /v1/pins, /v1/activity and /v1/questions route (2026-12-31: a tokenless
// POST /v1/push/system reached a real phone). Every one of those calls
// leaves the proxy through delegate.ts → HTTPAgentUpstream.extension; this
// pins that each carries `Authorization: Bearer <token>`.
//
// The upstream is a server this test opens on port 0 — never a live port.
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

import { HTTPAgentUpstream } from '../upstream.ts';
import { __setUpstreamForTest } from '../index.ts';
import {
  delegateSystemPush,
  fetchPluginPushHealth,
  voiceSettings,
} from '../notifications/delegate.ts';

const TOKEN = 'delegate-test-token';

async function withPlugin(fn: (seen: Array<{ method: string; url: string; auth: string }>) => Promise<void>) {
  const seen: Array<{ method: string; url: string; auth: string }> = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method || '', url: req.url || '', auth: String(req.headers.authorization || '') });
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, settings: {}, push_health: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const { port } = server.address() as AddressInfo;
  __setUpstreamForTest(new HTTPAgentUpstream({ url: `http://127.0.0.1:${port}`, token: TOKEN }));
  try {
    await fn(seen);
  } finally {
    __setUpstreamForTest(null);
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test('delegate: the capture-stall system push carries the bearer token', async () => {
  await withPlugin(async (seen) => {
    const r = await delegateSystemPush({ title: 'Recording stalled', body: 'x', tag: 'capture' });
    assert.equal(r.status, 200);
    assert.deepEqual(seen.map((s) => [s.method, s.url, s.auth]), [['POST', '/v1/push/system', `Bearer ${TOKEN}`]]);
  });
});

test('delegate: request-handling delegates forward the bearer token upstream', async () => {
  const delegate = await import('../notifications/delegate.ts');
  await withPlugin(async (seen) => {
    const fakeReq = (body: unknown, url = '/x') => {
      const r: any = Readable.from(body === null ? [] : [Buffer.from(JSON.stringify(body))]);
      r.url = url;
      return r as http.IncomingMessage;
    };
    const fakeRes = () => {
      const r: any = { status: 0, writeHead(s: number) { r.status = s; }, end() {} };
      return r as http.ServerResponse;
    };
    await delegate.delegateSubscribe(fakeReq({ endpoint: 'https://push.example/1', keys: { p256dh: 'p', auth: 'a' } }), fakeRes());
    await delegate.delegateSubscribeNative(fakeReq({ platform: 'ios', token: 'a'.repeat(64) }), fakeRes());
    await delegate.delegateTest(fakeReq({ chat_id: 'c1' }), fakeRes());
    await delegate.delegateVisibility(fakeReq({ chat_id: 'c1', visible: true }), fakeRes());
    await delegate.delegateUnread(fakeReq(null), fakeRes());
    await delegate.delegateUnreadSeen(fakeReq({ chat_id: 'parley:c1' }), fakeRes());
    await delegate.delegateUnreadMark(fakeReq({ chat_id: 'parley:c1', marked: true }), fakeRes());
    await delegate.delegatePinUpsert(fakeReq({ chat_id: 'c1', msg_id: 'm1', role: 'user', text: 'hi' }), fakeRes());
    await delegate.delegateActivitySeen(fakeReq({ all: true }), fakeRes());
    await delegate.delegateActivityDelete(fakeReq(null), fakeRes(), 'a1');
    await delegate.delegateQuestionAnswer(fakeReq({ response: 'yes' }), fakeRes(), 'q1');
    await fetchPluginPushHealth();
    await voiceSettings();
    const paths = seen.map((s) => `${s.method} ${s.url}`);
    for (const must of ['POST /v1/push/subscribe', 'POST /v1/push/subscribe-native', 'POST /v1/push/test',
      'POST /v1/push/visibility', 'GET /v1/unread', 'POST /v1/unread/seen', 'POST /v1/unread/mark', 'POST /v1/pins',
      'POST /v1/activity/seen', 'DELETE /v1/activity/a1', 'POST /v1/questions/q1', 'GET /v1/push/health',
      'GET /v1/user-settings']) {
      assert.ok(paths.includes(must), `${must} not forwarded (saw ${paths.join(', ')})`);
    }
    for (const s of seen) assert.equal(s.auth, `Bearer ${TOKEN}`, `${s.method} ${s.url} went upstream without the token`);
  });
});
