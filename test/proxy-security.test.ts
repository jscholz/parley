import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { BlockedUrl, browserNetworkArgs, interceptPublicRequests, previewResponse, publicTarget } from '../proxy/http/public-url.ts';
import { csrfCheck, NATIVE_SHELL_ORIGINS } from '../proxy/http/csrf.ts';
import { handleAttachmentRegister } from '../proxy/parley/attachments.ts';
import { handleMediaRegister } from '../proxy/parley/media.ts';

const external = { address: '93.184.216.34', family: 4 };
const internal = { address: '127.0.0.1', family: 4 };
const resolve = async (host: string) => host === '127.0.0.1.nip.io' ? [internal] : [external];

test('public URLs require every DNS answer and literal address to be public', async () => {
  for (const host of ['127.0.0.1.nip.io', '127.1', '10.1.2.3', '172.31.0.1', '192.168.0.1',
    '100.64.0.0', '100.127.255.255', '169.254.169.254', '[::1]', '[::ffff:127.0.0.1]',
    '[fd00::1]', '[febf::1]', '[::]', '[64:ff9b::7f00:1]']) {
    await assert.rejects(publicTarget('http://' + host, resolve), BlockedUrl, host);
  }
  await assert.rejects(publicTarget('https://example.org', async () => [external, internal]), BlockedUrl);
  await publicTarget('https://[2606:4700:4700::1111]', resolve);
});

function reply(location?: string, html = '') {
  return Object.assign(Readable.from([Buffer.from(html)]), {
    statusCode: location ? 302 : 200, headers: { location },
    rawHeaders: location ? ['Location', location] : ['Content-Type', 'text/html'],
  }) as unknown as IncomingMessage;
}

test('preview validates each redirect before connecting and follows at most five', async () => {
  const signal = new AbortController().signal;
  for (const location of ['http://127.0.0.1/', '//127.0.0.1.nip.io/']) {
    let calls = 0;
    await assert.rejects(previewResponse('https://example.org', signal, resolve, async () => {
      calls++;
      return reply(location);
    }), BlockedUrl);
    assert.equal(calls, 1);
  }
  let calls = 0;
  const result = await previewResponse('https://example.org', signal, resolve, async ({ addresses }) => {
    assert.deepEqual(addresses, [external]);
    return reply(++calls <= 5 ? '/next' : undefined);
  });
  assert.equal(result.url, 'https://example.org/next');
  assert.equal(calls, 6);
  await assert.rejects(previewResponse('https://example.org', signal, resolve, async () => reply('/loop')), /too many/);
});

test('Chromium intercepts redirects, navigation and subresources', {
  skip: !existsSync(process.env.PLAYWRIGHT_CHROMIUM || chromium.executablePath()),
}, async () => {
  const browser = await chromium.launch({ args: browserNetworkArgs, executablePath: process.env.PLAYWRIGHT_CHROMIUM });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const sent: string[] = [];
    const redirects = { '/': '/ok', '/img': 'http://127.0.0.1/secret', '/bad': 'http://[::1]/', '/loop': '/loop' };
    await interceptPublicRequests(page, resolve, async ({ url }) => {
      sent.push(url.pathname);
      return reply(redirects[url.pathname], '<title>Hello</title><img src="/img"><script src="/asset"></script>');
    });
    await page.goto('https://example.org/');
    assert.equal(await page.title(), 'Hello');
    assert.equal(page.url(), 'https://example.org/ok');
    assert(sent.includes('/asset') && sent.includes('/img') && !sent.includes('/secret'));
    for (const path of ['bad', 'loop']) {
      await assert.rejects(page.goto('https://example.org/' + path), /ERR_BLOCKED_BY_CLIENT/);
    }
    assert.equal(sent.filter(x => x === '/loop').length, 6);
  } finally { await browser.close(); }
});

for (const handler of [handleMediaRegister, handleAttachmentRegister]) {
  test(handler.name + ' requires direct loopback and limits declared and streamed bytes', async () => {
    async function status(remoteAddress: string, headers = {}, chunks: Buffer[] = []) {
      const req = Object.assign(Readable.from(chunks), { socket: { remoteAddress }, headers });
      let code: number;
      const res = { writeHead(status: number) { code = status; }, end() {} };
      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
      return code;
    }
    assert.equal(await status('100.64.0.2'), 403);
    assert.equal(await status('127.0.0.1', { 'x-forwarded-for': '192.168.1.3' }), 403);
    assert.equal(await status('::1', { 'x-forwarded-host': 'example.org' }), 403);
    assert.equal(await status('::ffff:127.0.0.1', { 'content-length': '16385' }), 413);
    assert.equal(await status('::1', {}, [Buffer.alloc(16384), Buffer.alloc(1)]), 413);
  });
}

test('HTTP(S) localhost gets no native shell CSRF or CORS exemption', () => {
  for (const origin of ['http://localhost', 'https://localhost']) {
    assert(!NATIVE_SHELL_ORIGINS.has(origin));
    const req = { method: 'POST', headers: { host: 'proxy.example', origin } } as IncomingMessage;
    assert.equal(csrfCheck(req)?.status, 403);
    req.headers.host = 'localhost';
    assert.equal(csrfCheck(req), null);
  }
});

test('the echo test may upload raw audio; its JSON routes still require JSON', () => {
  const post = (url: string, type: string) => csrfCheck({
    method: 'POST', url, headers: { 'content-type': type, 'content-length': '4' },
  } as unknown as IncomingMessage);
  assert.equal(post('/api/rtc/probe/abc123/reference', 'application/octet-stream'), null);
  assert.equal(post('/api/rtc/probe/abc123/D', 'application/octet-stream'), null);
  assert.equal(post('/api/rtc/probe/abc123/results', 'application/octet-stream')?.status, 415);
  assert.equal(post('/api/rtc/offer', 'application/octet-stream')?.status, 415);
});
