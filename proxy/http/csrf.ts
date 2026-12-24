// Cross-site request forgery protection for the whole proxy (review findings 2/3,
// 2026-12-20). Parley has no login: whoever reaches the proxy (the tailnet, or
// loopback) is the owner. That leaves one browser attack: a web page the owner
// visits making their browser send a state-changing request to the proxy. CORS
// only hides the RESPONSE from that page; the request itself still lands. So
// every POST / PUT / PATCH / DELETE is checked here, before any route runs:
//
//   1. Origin. A browser always sends Origin on a cross-origin POST/PUT/PATCH/
//      DELETE (and on same-origin ones in every current engine). If Origin — or,
//      without it, Referer — is present, it must be this proxy's own origin: the
//      host the request was sent to (Host, or X-Forwarded-Host behind a TLS
//      front such as `tailscale serve`), the old native-shell origins
//      (capacitor://localhost …, a frozen app may still be installed), or one
//      listed in PARLEY_TRUSTED_ORIGINS (comma-separated, for a front that
//      rewrites Host). `Origin: null` (sandboxed frames, file://) is refused.
//      Neither header = not a browser (the native app's URLSession, the audio
//      bridge, the backend plugin, curl, node scripts): allowed — those clients
//      cannot be driven by a foreign web page.
//   2. Body type. A JSON body must say `Content-Type: application/json`. The
//      three types a browser sends cross-origin WITHOUT a preflight — text/plain,
//      application/x-www-form-urlencoded, multipart/form-data — are refused on
//      every route except the four raw-body ones (an uploaded file may well be
//      text/plain); those rely on check 1.
//
// The recovery key and the backup download additionally need sameOriginStrict()
// (proxy/parley/backup.ts): not even the legacy native-shell origins.
//
// Strip-only TS: no enums, parameter properties or namespaces.

import type { IncomingMessage } from 'node:http';

/** The old Capacitor/Ionic shells' asset origins (src/apiBase.ts; CAP is gone from
 *  the repo, tag cap-final, but an installed app may still call in).
 *  Ordinary HTTP(S) localhost pages follow the usual host/trusted-origin
 *  checks. Native iOS uses URLSession without a shell Origin. */
export const NATIVE_SHELL_ORIGINS: ReadonlySet<string> = new Set([
  'capacitor://localhost',
  'ionic://localhost',
]);

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Routes whose body is raw bytes of any type (audio, images, an uploaded file). */
const RAW_BODY_ROUTES: RegExp[] = [
  /^\/api\/parley\/upload(?:\?|$)/,
  /^\/transcribe(?:\?|$)/,
  /^\/api\/parley\/captures\/[^/?]+\/segments\/[^/?]+(?:\?|$)/,
  /^\/api\/parley\/captures\/[^/?]+\/frames(?:\?|$)/,
  // The echo test uploads raw PCM (its reference and the three local recordings).
  /^\/api\/rtc\/probe\/[^/?]+\/(?:reference|[CDE])(?:\?|$)/,
];

/** Body types a browser may send cross-origin without asking first (no preflight). */
const SIMPLE_TYPES = new Set(['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data']);

function trustedExtra(): Set<string> {
  return new Set((process.env.PARLEY_TRUSTED_ORIGINS || '').split(',').map((s) => s.trim().toLowerCase().replace(/\/+$/, '')).filter(Boolean));
}

function first(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? v[0] : v || '').split(',')[0].trim();
}

/** host[:port] with the scheme's default port dropped, lower-cased. */
function normHost(host: string, scheme?: string): string {
  const h = host.trim().toLowerCase();
  if (scheme === 'https:' && h.endsWith(':443')) return h.slice(0, -4);
  if (scheme === 'http:' && h.endsWith(':80')) return h.slice(0, -3);
  return h;
}

/** The hosts this request was addressed to: Host, and X-Forwarded-Host from a front. */
function ownHosts(req: IncomingMessage): string[] {
  const out: string[] = [];
  for (const raw of [first(req.headers.host), first(req.headers['x-forwarded-host'])]) {
    if (!raw) continue;
    const h = raw.toLowerCase();
    out.push(h, h.replace(/:(80|443)$/, ''));
  }
  return out;
}

function parseOrigin(value: string): URL | null {
  try { return new URL(value); } catch { return null; }
}

/** The request's browser origin: Origin, else the origin of Referer; null = neither sent. */
export function requestOrigin(req: IncomingMessage): string | null {
  const o = first(req.headers.origin);
  if (o) return o;
  const ref = first(req.headers.referer);
  if (!ref) return null;
  const u = parseOrigin(ref);
  return u ? u.origin : 'null';
}

/** True when `origin` is this proxy itself (the host the request was sent to). */
function isOwnOrigin(req: IncomingMessage, origin: string): boolean {
  const u = parseOrigin(origin);
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || !u.host) return false;
  const hosts = ownHosts(req);
  return hosts.includes(normHost(u.host, u.protocol)) || hosts.includes(u.host.toLowerCase());
}

/** Origin policy for state-changing requests. */
export function originAllowed(req: IncomingMessage): boolean {
  const origin = requestOrigin(req);
  if (origin === null) return true;                         // not a browser
  const o = origin.toLowerCase().replace(/\/+$/, '');
  if (o === 'null' || !o) return false;
  if (NATIVE_SHELL_ORIGINS.has(o) || trustedExtra().has(o)) return true;
  return isOwnOrigin(req, o);
}

/** Stricter, for the recovery key and the backup download: a browser request must
 *  come from this proxy's own page (Origin/Referer, and Sec-Fetch-Site when sent). */
export function sameOriginStrict(req: IncomingMessage): boolean {
  const site = first(req.headers['sec-fetch-site']).toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = requestOrigin(req);
  if (origin === null) return true;                         // not a browser (or a typed URL: Sec-Fetch-Site none)
  const o = origin.toLowerCase().replace(/\/+$/, '');
  return o !== 'null' && (isOwnOrigin(req, o) || trustedExtra().has(o));
}

function hasBody(req: IncomingMessage): boolean {
  const len = Number(req.headers['content-length'] || 0);
  return len > 0 || !!req.headers['transfer-encoding'];
}

function mimeOf(req: IncomingMessage): string {
  return first(req.headers['content-type']).split(';')[0].trim().toLowerCase();
}

export interface CsrfVerdict { status: number; error: string; message: string }

/** null = let the request through; otherwise the refusal to send. */
export function csrfCheck(req: IncomingMessage): CsrfVerdict | null {
  const method = (req.method || 'GET').toUpperCase();
  if (!MUTATING.has(method)) return null;
  if (!originAllowed(req)) {
    return { status: 403, error: 'cross_origin', message: 'This request came from another site and was refused.' };
  }
  const url = req.url || '';
  if (RAW_BODY_ROUTES.some((re) => re.test(url))) return null;
  if (!hasBody(req)) return null;
  const mime = mimeOf(req);
  if (mime === 'application/json' || mime.endsWith('+json')) return null;
  // Every non-raw route takes JSON; anything else (the cross-origin-simple types
  // above all, or no type at all) is refused.
  return {
    status: 415, error: 'json_required',
    message: SIMPLE_TYPES.has(mime)
      ? `A ${mime} body is not accepted here; send JSON with Content-Type: application/json.`
      : 'Send the body as JSON, with Content-Type: application/json.',
  };
}
