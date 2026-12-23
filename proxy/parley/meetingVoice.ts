import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { captureKind, getCapture } from './capture.ts';

const path = '/api/rtc/meeting';
const sockets = new WebSocketServer({ noServer: true, maxPayload: 350000, perMessageDeflate: false });
const invitations = new Map<string, string>();

// Bind an upgrade to an ordinary authenticated HTTP read of this capture.
// The proxy is single-owner. Its front door enforces the deployment's auth.
export async function invite(req: IncomingMessage, res: ServerResponse, id: string) {
  const capture = await getCapture(id).catch(() => null);
  if (!capture || captureKind(capture) !== 'meeting' || capture.status !== 'recording' || !capture.linked_chat) return false;
  const key = randomUUID();
  invitations.set(key, id);
  setTimeout(() => invitations.delete(key), 30000).unref();
  const secure = 'encrypted' in req.socket || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `meeting=${key}; Path=${path}; HttpOnly; SameSite=Strict; Max-Age=30${secure ? '; Secure' : ''}`);
  return true;
}

async function meetingProfile(id: string, chat: unknown, resolveName: () => Promise<string>) {
  if (typeof id !== 'string') return null;
  const capture = await getCapture(id).catch(() => null);
  if (!capture || capture.status !== 'recording' || captureKind(capture) !== 'meeting'
      || !capture.linked_chat || capture.linked_chat !== chat) return null;
  const label = await resolveName().catch(() => null);
  return label === null ? undefined : { meeting: label || 'Agent', agentLabel: label };
}

export async function admitOffer(offer: Record<string, any>, readPrefs: () => Promise<Record<string, unknown>>,
                                  resolveName: () => Promise<string>) {
  if (offer.mode?.toLowerCase() !== 'live') return 200;
  if (offer.meeting != null) {
    if (typeof offer.meeting !== 'string' || offer.liveCallSave !== 'off') return 400;
    const profile = await meetingProfile(offer.capture_id, offer.chat_id, resolveName);
    if (!profile) return profile === null ? 403 : 503;
    Object.assign(offer, profile);
    return 200;
  }
  let prefs: Record<string, unknown> = {};
  try { prefs = await readPrefs(); } catch { /* No audio without explicit consent. */ }
  // As in the settings migration, an explicit false supersedes the old toggle.
  const off = prefs.callOffRecord ?? (prefs.liveCallSave === 'off');
  const audio = prefs.callKeepAudio ?? (prefs.liveCallSave === 'full');
  offer.liveCallSave = offer.liveCallSave === 'off' || off === true ? 'off'
    : offer.liveCallSave === 'full' && off === false && audio === true ? 'full' : 'text';
  return 200;
}

export function upgradeMeeting(req: IncomingMessage, socket: Duplex, head: Buffer, bridge: string, resolveName: () => Promise<string>) {
  const key = req.headers.cookie?.match(/(?:^|;\s*)meeting=([^;]+)/)?.[1] || '';
  const id = invitations.get(key);
  if (!id || req.url !== path || req.method !== 'GET' || req.headers['sec-websocket-protocol']) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return;
  }
  invitations.delete(key);
  sockets.handleUpgrade(req, socket, head, client => {
    const drops = { mic: 0, speaker: 0 };
    function dropped(direction: keyof typeof drops) {
      console.warn('meeting binary dropped', direction, ++drops[direction]);
    }
    let upstream: WebSocket | undefined;
    let started = false, ready = false;
    const fail = (code: string, status = 1011) => {
      if (client.readyState !== WebSocket.OPEN) return;
      client.send(JSON.stringify({ type: 'error', code }));
      client.close(status);
    };
    const timeout = setTimeout(() => fail('timeout'), 15000);
    client.on('error', () => client.terminate());
    client.on('close', () => { clearTimeout(timeout); upstream?.close(); });
    client.on('message', async (data, binary) => {
      if (started) {
        if (!ready || !upstream || upstream.readyState !== WebSocket.OPEN) return fail('not_ready', 1002);
        if (!binary || upstream.bufferedAmount < 96000) upstream.send(data, { binary });
        else dropped('mic');
        return;
      }
      started = true;
      let start;
      try { start = JSON.parse(data.toString()); } catch { return fail('bad_start', 1002); }
      if (binary || start?.type !== 'start' || start.mode !== 'live' || start.liveCallSave !== 'off'
          || typeof start.muted !== 'boolean' || typeof start.meeting !== 'string') return fail('bad_start', 1002);
      if (id !== start.capture_id) return fail('forbidden', 1008);
      const profile = await meetingProfile(id, start.chat_id, resolveName);
      if (profile === null) return fail('forbidden', 1008);
      if (!profile) return fail('profile_unavailable');
      if (client.readyState !== WebSocket.OPEN) return;
      const url = new URL('/v1/rtc/meeting', bridge);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = upstream = new WebSocket(url, { maxPayload: 65536, perMessageDeflate: false });
      ws.on('open', () => ws.send(JSON.stringify({ ...start, ...profile })));
      ws.on('error', () => fail('upstream'));
      ws.on('close', code => client.close([1000, 1002, 1008].includes(code) ? code : 1011));
      ws.on('message', (frame, binary) => {
        if (client.readyState !== WebSocket.OPEN) return;
        if (!binary && !ready) {
          try { ready = JSON.parse(frame.toString()).type === 'ready'; } catch { return fail('upstream'); }
          if (ready) clearTimeout(timeout);
        }
        if (!binary || (ready && client.bufferedAmount < 96000)) client.send(frame, { binary });
        else dropped('speaker');
      });
    });
  });
}
