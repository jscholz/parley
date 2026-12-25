// Parley proxy — health extension (Settings › Integrations: integrations +
// system checks).
//
//   GET  /api/parley/health                         → upstream GET  /v1/health
//   POST /api/parley/health/{id}/run                → upstream POST /v1/health/{id}/run
//   GET  /api/parley/health/catalog                 → upstream GET  /v1/health/catalog
//   POST /api/parley/health/catalog/{p}/add         → upstream POST /v1/health/catalog/{p}/add
//   POST /api/parley/health/custom                  → upstream POST /v1/health/custom (register a user-made integration)
//   POST /api/parley/health/{id}/actions/{action}   → upstream POST …/actions/{action}
//        (for `connect` the proxy stamps `origin` = oauthRedirectOrigin(req): an
//        origin derived from the request it received, never one the client
//        names — see below — so the agent builds a redirect URI back to THIS proxy)
//   GET  /api/parley/health/flows/{flow}            → upstream GET  /v1/health/flows/{flow}
//   POST /api/parley/health/flows/{flow}/cancel     → upstream POST …/cancel
//   GET  /api/parley/integrations/oauth/callback/{server}?code&state
//        → upstream GET /v1/health/oauth/callback/{server} and a small
//        "you can close this tab" page (the provider redirects the BROWSER here).
//
// Contract: docs/ABSTRACT_AGENT_PROTOCOL.md "Optional health extension".
// Thin forward like settings.ts / jobs.ts: the agent owns the check list,
// the reports and the runners; 404 from the agent → 404 here so the PWA
// shows "not supported".
import { getUpstream } from './index.ts';
import { UpstreamHTTPError } from './upstream.ts';
import { NATIVE_SHELL_ORIGINS, requestOrigin } from '../http/csrf.ts';

const CHECK_ID_RE = /^[a-z0-9_-]{1,32}$/;

function json(res: any, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function forwardError(res: any, e: any, what: string) {
  if (e instanceof UpstreamHTTPError) { json(res, e.status, e.body ?? { error: { message: e.message } }); return; }
  console.warn(`[parley] ${what} failed:`, e?.message);
  json(res, 502, { error: { message: e?.message || 'upstream error' } });
}

export async function handleParleyHealthList(_req: any, res: any) {
  const upstream = getUpstream();
  if (!upstream) { json(res, 503, { error: 'parley_platform_unconfigured' }); return; }
  try {
    const payload = await upstream.listHealth();
    if (payload === null) { json(res, 404, { error: { message: 'agent does not implement /v1/health' } }); return; }
    json(res, 200, payload);
  } catch (e: any) { forwardError(res, e, 'health list'); }
}

export async function handleParleyHealthRun(_req: any, res: any, id: string) {
  const upstream = getUpstream();
  if (!upstream) { json(res, 503, { error: 'parley_platform_unconfigured' }); return; }
  if (!CHECK_ID_RE.test(id)) { json(res, 400, { error: { message: 'invalid check id' } }); return; }
  try { json(res, 200, await upstream.runHealth(id)); }
  catch (e: any) { forwardError(res, e, `health run ${id}`); }
}

// A path segment forwarded to the agent: no '.'/'..' (fetch would normalise
// /v1/health/flows/.. to /v1/health — review finding 7).
const SUB_ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9_.~-]{1,128}$/;

/** A route segment from the URL, decoded without throwing: '' when malformed
 *  (the handlers answer 400 for ''). */
export function healthSegment(raw: string): string {
  try { return decodeURIComponent(raw); } catch { return ''; }
}

function readBody(req: any): Promise<any> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c: any) => { data += c; if (data.length > 64 * 1024) { data = ''; req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
    req.on('error', () => resolve({}));
  });
}

function firstHeader(v: unknown): string {
  return String(Array.isArray(v) ? v[0] : v || '').split(',')[0].trim();
}

/** The value the NEAREST proxy added (rightmost): a front that appends to a
 *  client-sent X-Forwarded-* leaves the client's guess on the left. */
function nearestHeader(v: unknown): string {
  const parts = String(Array.isArray(v) ? v[v.length - 1] : v || '').split(',');
  return parts[parts.length - 1].trim();
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

/** A bare http(s) origin — nothing else: no path, query, fragment, userinfo
 *  (even empty), zone id, empty port or odd characters. Returned as a URL whose
 *  `.origin` is the CANONICAL form (default port dropped, IPv6 compressed), so
 *  `https://h:443` and `https://h` compare equal everywhere. */
function originOf(value: string): URL | null {
  const v = value.trim().replace(/\/+$/, '');
  if (!v || /[^\x21-\x7e]|\\|@|%/.test(v) || !/^https?:\/\/[^/?#]+$/i.test(v) || /:$/.test(v)) return null;
  try {
    const u = new URL(v);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.host || u.username || u.password || u.search || u.hash) return null;
    return u;
  } catch { return null; }
}

function trustedOrigins(): Set<string> {
  return new Set(`${process.env.PARLEY_TRUSTED_ORIGINS || ''},${process.env.PARLEY_PUBLIC_ORIGIN || ''}`
    .split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean)
    .map((s) => originOf(s)?.origin || '').filter(Boolean));
}

/** The origin an OAuth provider must send the user's browser back to: derived
 *  from the request this proxy received, never taken from the client.
 *
 *  - Host (with https when this proxy terminates TLS itself), or — only from a
 *    loopback peer, i.e. a TLS front on this machine such as `tailscale serve` —
 *    X-Forwarded-Host / X-Forwarded-Proto (first value of each);
 *  - a browser's Origin must equal that derived origin exactly (scheme too), or
 *    be listed in PARLEY_TRUSTED_ORIGINS / PARLEY_PUBLIC_ORIGIN (a front that
 *    rewrites Host); the old native-shell origins fall back to the derived one;
 *  - https only, except a loopback host (this machine itself).
 *  Returns {origin} or {error} (the request is refused; nothing is forwarded). */
export function oauthRedirectOrigin(req: any): { origin: string } | { error: string } {
  const peer = String(req.socket?.remoteAddress || '');
  const loopbackPeer = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  const fwdHost = loopbackPeer ? nearestHeader(req.headers?.['x-forwarded-host']) : '';
  const fwdProto = loopbackPeer ? nearestHeader(req.headers?.['x-forwarded-proto']).toLowerCase() : '';
  const host = fwdHost || firstHeader(req.headers?.host);
  if (!host) return { error: 'no Host header' };
  const proto = fwdProto === 'https' || fwdProto === 'http' ? fwdProto : (req.socket?.encrypted ? 'https' : 'http');
  const derived = originOf(`${proto}://${host}`);
  const sentRaw = requestOrigin(req);
  const sent = sentRaw && !NATIVE_SHELL_ORIGINS.has(sentRaw.toLowerCase()) ? originOf(sentRaw) : null;
  let chosen: URL | null = derived;
  if (sentRaw && !NATIVE_SHELL_ORIGINS.has(sentRaw.toLowerCase())) {
    if (!sent) return { error: 'the page this request came from is not a usable origin' };
    const trusted = trustedOrigins().has(sent.origin);
    // A TLS front on this machine that does not say X-Forwarded-Proto: the browser's
    // https Origin for the very same host stands in for it.
    const sameHostViaFront = loopbackPeer && !fwdProto && derived && sent.host === derived.host && sent.protocol === 'https:';
    if (!trusted && !sameHostViaFront && (!derived || sent.origin !== derived.origin)) {
      return { error: `this page (${sent.origin}) is not this Parley's own address (behind a reverse proxy on another machine? list its https address in PARLEY_TRUSTED_ORIGINS)` };
    }
    chosen = sent;
  }
  if (!chosen) return { error: 'cannot work out this Parley\'s address' };
  if (chosen.protocol !== 'https:' && !isLoopbackHost(chosen.hostname)) {
    return { error: 'signing in needs Parley opened over https:// (plain http:// only on this machine itself)' };
  }
  return { origin: chosen.origin };
}

async function passthrough(res: any, what: string, call: () => Promise<{ status: number; body: any }>) {
  const upstream = getUpstream();
  if (!upstream) { json(res, 503, { error: 'parley_platform_unconfigured' }); return;
  }
  if (typeof upstream.healthCall !== 'function') { json(res, 404, { error: { message: 'agent does not implement integration flows' } }); return; }
  try {
    const r = await call();
    json(res, r.status, r.body ?? {});
  } catch (e: any) { forwardError(res, e, what); }
}

export async function handleParleyHealthCatalog(_req: any, res: any) {
  await passthrough(res, 'health catalog', () => getUpstream()!.healthCall!('GET', 'catalog'));
}

export async function handleParleyHealthCatalogAdd(req: any, res: any, provider: string) {
  if (!SUB_ID_RE.test(provider)) { json(res, 400, { error: { message: 'invalid provider' } }); return; }
  const body = await readBody(req);
  const { origin: _ignored, ...rest } = body && typeof body === 'object' ? body : ({} as any);
  await passthrough(res, `health catalog add ${provider}`, () =>
    getUpstream()!.healthCall!('POST', `catalog/${encodeURIComponent(provider)}/add`, rest));
}

export async function handleParleyHealthCustomAdd(req: any, res: any) {
  const body = await readBody(req);
  await passthrough(res, 'health custom add', () => getUpstream()!.healthCall!('POST', 'custom', body));
}

export async function handleParleyHealthAction(req: any, res: any, id: string, action: string) {
  if (!CHECK_ID_RE.test(id) || !CHECK_ID_RE.test(action)) { json(res, 400, { error: { message: 'invalid id' } }); return; }
  const body = await readBody(req);
  const { origin: _clientSaid, ...rest } = body && typeof body === 'object' ? body : ({} as any);
  const fwd: Record<string, unknown> = { ...rest };
  if (action === 'connect') {
    const o = oauthRedirectOrigin(req);
    if ('error' in o) { json(res, 400, { error: { type: 'invalid_request_error', message: `Cannot start the sign-in: ${o.error}.` } }); return; }
    fwd.origin = o.origin;
  }
  await passthrough(res, `health action ${id}/${action}`, () =>
    getUpstream()!.healthCall!('POST', `${encodeURIComponent(id)}/actions/${encodeURIComponent(action)}`, fwd));
}

export async function handleParleyHealthFlow(_req: any, res: any, flowId: string, cancel: boolean) {
  if (!SUB_ID_RE.test(flowId)) { json(res, 400, { error: { message: 'invalid flow id' } }); return; }
  await passthrough(res, `health flow ${flowId}`, () =>
    cancel ? getUpstream()!.healthCall!('POST', `flows/${encodeURIComponent(flowId)}/cancel`, {})
           : getUpstream()!.healthCall!('GET', `flows/${encodeURIComponent(flowId)}`));
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

/** The page the user's browser lands on after the provider redirects.
 *  No script: the pane polls the flow and wakes when the user comes back to
 *  it (focus / visibility), so nothing is posted to any other window.
 *  Exported for the unit test. */
export function oauthCallbackPage(ok: boolean, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Parley · ${ok ? 'Signed in' : 'Sign-in problem'}</title>
<style>body{margin:0;font:16px/1.5 system-ui,sans-serif;background:#0f1211;color:#e6e8e6;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{max-width:28rem;padding:24px;text-align:center}h1{font-size:1.25rem;margin:0 0 8px}p{margin:0;color:#a9b0ac}</style></head>
<body><main><h1>${ok ? '✅ Signed in' : '⚠️ Sign-in problem'}</h1><p>${esc(message)}</p></main></body></html>`;
}

/** Headers for the callback page: the URL carries `code` and `state`. */
export const OAUTH_CALLBACK_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
  'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

/** An error message with any URL query (code, state …) stripped, for the log. */
function logSafe(msg: unknown): string {
  return String(msg ?? '').replace(/\?[^\s'"]*/g, '?[redacted]').slice(0, 300);
}

export async function handleParleyOAuthCallback(req: any, res: any, server: string) {
  const upstream = getUpstream();
  const html = (status: number, ok: boolean, message: string) => {
    res.writeHead(status, OAUTH_CALLBACK_HEADERS);
    res.end(oauthCallbackPage(ok, message));
  };
  if (!upstream || typeof upstream.healthCall !== 'function') { html(503, false, 'Parley is not connected to its agent right now.'); return; }
  if (!SUB_ID_RE.test(server)) { html(400, false, 'This sign-in link is not valid.'); return; }
  const url = new URL(req.url, 'http://x');
  const qs = new URLSearchParams();
  for (const k of ['code', 'state', 'error', 'iss', 'error_description']) {
    const v = url.searchParams.get(k);
    if (v !== null) qs.set(k, v);
  }
  try {
    const r = await upstream.healthCall('GET', `oauth/callback/${encodeURIComponent(server)}?${qs.toString()}`);
    const body = r.body || {};
    const ok = r.status === 200 && body.ok === true;
    html(ok ? 200 : (r.status >= 400 ? r.status : 400), ok, String(body.message || (ok ? 'Signed in. You can close this tab and go back to Parley.' : 'Something went wrong. Go back to Parley and try again.')));
  } catch (e: any) {
    console.warn(`[parley] oauth callback ${server} failed: ${logSafe(e?.message)}`);
    html(502, false, 'Parley could not reach its agent to finish the sign-in. Go back to Parley and try again.');
  }
}
