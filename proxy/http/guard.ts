/** A request handler that cannot take the process down.
 *
 *  The proxy's handler is async, and Node ends the process on an unhandled
 *  promise rejection. A single request whose path held a malformed percent
 *  escape (`GET /api/parley/sessions/%ZZ` → `decodeURIComponent` throws
 *  URIError) therefore killed the whole proxy — calls, meeting uploads and
 *  every open event stream with it — and any web page could send it, since
 *  GETs skip the CSRF check. `guarded()` turns a throw or rejection into a
 *  response for that one request: 400 for a malformed address, 500 otherwise. */

import type http from 'node:http';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => unknown;

export function guarded(handler: Handler, report: (err: unknown, req: http.IncomingMessage) => void = () => {}): http.RequestListener {
  const fail = (err: unknown, req: http.IncomingMessage, res: http.ServerResponse) => {
    try { report(err, req); } catch { /* reporting must not throw either */ }
    try {
      if (res.headersSent) { res.end(); return; }
      const bad = err instanceof URIError;
      res.writeHead(bad ? 400 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: bad ? 'malformed_url' : 'internal_error' }));
    } catch { try { res.destroy(); } catch { /* already gone */ } }
  };
  return (req, res) => {
    try {
      const out = handler(req, res);
      if (out && typeof (out as Promise<unknown>).then === 'function') (out as Promise<unknown>).then(undefined, (err) => fail(err, req, res));
    } catch (err) { fail(err, req, res); }
  };
}
