import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';

const path = '/api/rtc/dictation';
const sessions = new Set<string>();
const sockets = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });

// Like meeting invitations, bind the upgrade to a request through the deployment's
// authenticated HTTP front door. A dictation has no capture to look up.
export function admitDictation(req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  if (sessions.size >= 256) {
    res.writeHead(429).end();
    return;
  }
  const key = randomUUID();
  sessions.add(key);
  setTimeout(() => sessions.delete(key), 30000).unref();
  const secure = 'encrypted' in req.socket || String(req.headers['x-forwarded-proto']).split(',')[0].trim().toLowerCase() === 'https';
  res.setHeader('Set-Cookie', `dictation=${key}; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=30${secure ? '; Secure' : ''}`);
  res.writeHead(204).end();
}

export function upgradeDictation(req: IncomingMessage, socket: Duplex, head: Buffer, bridge: string) {
  const key = req.headers.cookie?.match(/(?:^|;\s*)dictation=([^;]+)/)?.[1] || '';
  if (req.method !== 'GET' || req.url !== path || req.headers['sec-websocket-protocol'] || !sessions.delete(key)) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  sockets.handleUpgrade(req, socket, head, client => {
    const url = new URL('/v1/rtc/dictation', bridge);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const upstream = new WebSocket(url, { maxPayload: 65536, perMessageDeflate: false, handshakeTimeout: 10000 });
    client.pause();
    const pending: Array<() => void> = [];
    upstream.once('open', () => {
      if (!pending.length) client.resume();
      for (const send of pending.splice(0)) send();
    });
    function relay(from: WebSocket, to: WebSocket) {
      from.on('error', () => from.terminate());
      from.on('close', code => to.close(code === 1000 ? 1000 : 1011));
      from.on('message', (data, binary) => {
        from.pause();
        const send = () => to.send(data, { binary }, err => err ? from.terminate() : from.resume());
        if (to.readyState === WebSocket.CONNECTING && pending.length < 16) pending.push(send);
        else if (to.readyState === WebSocket.OPEN) send();
        else from.terminate();
      });
    }
    relay(client, upstream);
    relay(upstream, client);
  });
}
