import { lookup } from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Page } from 'playwright-core';

const blocked = new BlockList();
for (const [ip, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) blocked.addSubnet(ip, prefix);
// Only global unicast IPv6, excluding transition ranges. This also excludes
// mapped IPv4, NAT64, ULA, link-local, unspecified and loopback addresses.
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');
blocked.addSubnet('2001::', 32, 'ipv6');

export class BlockedUrl extends Error {}
type Resolver = (host: string) => Promise<{ address: string, family: number }[]>;
const resolveAll: Resolver = host => lookup(host, { all: true });
const maxRedirects = 5;

export async function publicTarget(target: string, resolve = resolveAll) {
  let url: URL;
  try { url = new URL(target); } catch { throw new BlockedUrl('bad url'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new BlockedUrl('invalid HTTP URL');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (/(^|\.)localhost\.?$|^metadata\.google\.internal\.?$/i.test(host))
    throw new BlockedUrl('local hostname');
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await resolve(host);
  if (!addresses.length || addresses.some(({ address, family }) =>
    family === 4 ? !isIP(address) || blocked.check(address)
      : !global6.check(address, 'ipv6') || blocked.check(address, 'ipv6')
  )) throw new BlockedUrl('non-public address');
  return { url, addresses };
}

type Target = Awaited<ReturnType<typeof publicTarget>>;

// Preserve the HTTP Host and TLS server name, but never do a second DNS
// lookup between validation and connection (including dual-stack retries).
function requestOnce({ url, addresses }: Target, signal: AbortSignal,
  method = 'GET', headers: Record<string, string> = {}, body?: Buffer) {
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.request(url, {
      method, headers, signal, agent: false,
      lookup(_host, options, callback) {
        if (options.all) callback(null, addresses);
        else callback(null, addresses[0].address, addresses[0].family);
      },
    }, resolve);
    req.on('error', reject);
    req.end(body);
  });
}

export async function previewResponse(target: string, signal: AbortSignal,
  resolve = resolveAll, send = requestOnce) {
  let current = await publicTarget(target, resolve);
  for (let hops = 0; ; hops++) {
    const response = await send(current, signal, 'GET', {
      'User-Agent': 'Mozilla/5.0 (compatible; Parley/1.0)',
      Accept: 'text/html,application/xhtml+xml',
    });
    const location = response.headers.location;
    if (!location || ![301, 302, 303, 307, 308].includes(response.statusCode))
      return { response, url: current.url.href };
    response.destroy();
    if (hops >= maxRedirects) throw new BlockedUrl('too many redirects');
    current = await publicTarget(new URL(location, current.url).href, resolve);
  }
}

// Playwright route.continue() can skip redirect hops. CDP pauses each hop,
// including subresources. Fulfill one response at a time so Chromium retains
// redirect semantics (origin, cookies, relative URLs) without dialing hosts.
// Unintercepted traffic must fail closed, including workers and new windows.
export const browserNetworkArgs = [
  '--proxy-server=http://unreachable.invalid:80', '--proxy-bypass-list=<-loopback>',
  '--host-resolver-rules=MAP * ~NOTFOUND', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
];

export async function interceptPublicRequests(page: Page, resolve = resolveAll, send = requestOnce) {
  const session = await page.context().newCDPSession(page);
  const redirects = new Map<string, number>();
  const closed = new AbortController();
  page.once('close', () => closed.abort());
  session.on('Fetch.requestPaused', async ({ requestId, request, redirectedRequestId }) => {
    try {
      const hops = redirectedRequestId ? redirects.get(redirectedRequestId) : 0;
      if (hops == null || hops > maxRedirects) throw new BlockedUrl('too many redirects');
      const target = await publicTarget(request.url, resolve);
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(request.headers)) {
        if (!/^(host|connection|content-length|transfer-encoding|accept-encoding|upgrade|proxy-.*|:.*)$/i.test(key))
          headers[key] = value;
      }
      const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(15000)]);
      const response = await send(target, signal, request.method, headers,
        request.postData == null ? undefined : Buffer.from(request.postData));
      if (response.headers.location && response.statusCode >= 300 && response.statusCode < 400)
        redirects.set(requestId, hops + 1);
      const responseHeaders = [];
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        const name = response.rawHeaders[i];
        if (!/^(connection|transfer-encoding|keep-alive)$/i.test(name))
          responseHeaders.push({ name, value: response.rawHeaders[i + 1] });
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > 32 * 1024 * 1024) throw new Error('resource too large');
        chunks.push(chunk);
      }
      await session.send('Fetch.fulfillRequest', {
        requestId, responseCode: response.statusCode, responseHeaders,
        body: Buffer.concat(chunks).toString('base64'),
      });
    } catch {
      await session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => {});
    }
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
}
