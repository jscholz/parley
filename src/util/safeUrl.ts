/**
 * @fileoverview Which agent-supplied URLs may leave the app (window.open, an
 * anchor's href, the native shell's openExternal): `https:` anywhere, `http:`
 * only for this machine (a loopback host). Everything else — javascript:,
 * data:, file:, custom OS schemes, plain http to another host — is null, and
 * the caller renders it as inert text. Review finding 6 (2026-12-25).
 */

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
}

export function safeBrowserUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url || url.length > 8000) return null;
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.username || u.password) return null;
  if (u.protocol === 'https:' && u.hostname) return url;
  if (u.protocol === 'http:' && u.hostname && isLoopbackHost(u.hostname)) return url;
  return null;
}
