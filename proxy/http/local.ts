import type { IncomingMessage } from 'node:http';

/** The caller is a process on this machine: a loopback socket and no
 *  forwarding proxy in front (tailscale serve / funnel and any reverse
 *  proxy add X-Forwarded-For). */
export function isLocalCaller(req: IncomingMessage): boolean {
  const addr = String(req.socket?.remoteAddress || '');
  const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  return loopback && !req.headers['x-forwarded-for'] && !req.headers['x-forwarded-host'];
}
