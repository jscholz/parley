// Backups — Settings › Storage › Backups (the Parley box, docker/README.md "Backups").
//
// The proxy is a thin door to the box's backup tool (PARLEY_BACKUP_CMD, the box
// sets it to `python /opt/parley-box/backup/backup.py`). Every decision — what
// a snapshot holds, schedule, retention, destinations, health — lives in that
// tool; it runs on its own schedule under s6 and never needs the agent. Without
// PARLEY_BACKUP_CMD (any install that is not the box) every route answers 404
// and the UI shows no Backups block.
//
//   GET    /api/parley/backup                        status (never a secret)
//   POST   /api/parley/backup/run                    start a backup now (202; busy → 409)
//   POST   /api/parley/backup/download-ticket        a one-use, 60 s ticket for the download; needs
//                                                    `x-parley-intent: download-backup`, same origin
//   GET    /api/parley/backup/download?ticket=T      a .tar of the encrypted repository (same origin)
//   POST   /api/parley/backup/recovery-key           the recovery key — the ONE route that returns a
//                                                    secret; needs `x-parley-intent: show-recovery-key`
//                                                    and a same-origin request
//   POST   /api/parley/backup/recovery-key/saved     "I saved it"
//   POST   /api/parley/backup/destinations           add one (credentials in the body → the tool's stdin)
//   DELETE /api/parley/backup/destinations/{id}      forget one (its data stays where it is)
//
// Secrets never go on a command line (argv is world-readable in /proc): the
// body is piped to the tool's stdin. Nothing here logs a body or a response.

import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { sameOriginStrict } from '../http/csrf.ts';

const EX_BUSY = 75;
const MAX_BODY = 64 * 1024;
const DEST_ID_RE = /^[a-f0-9]{6,32}$/;

let cmdOverride: string[] | null = null;
/** Tests point the routes at a stand-in tool. */
export function setBackupCommandForTests(cmd: string[] | null): void { cmdOverride = cmd; }

function command(): string[] | null {
  if (cmdOverride) return cmdOverride;
  const raw = (process.env.PARLEY_BACKUP_CMD || '').trim();
  return raw ? raw.split(/\s+/) : null;
}

export function backupsAvailable(): boolean { return command() !== null; }

interface ToolResult { code: number; stdout: string; stderr: string }

function runTool(args: string[], input = '', timeoutMs = 30_000): Promise<ToolResult> {
  const cmd = command()!;
  return new Promise((resolve) => {
    const child = spawn(cmd[0], [...cmd.slice(1), ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: 127, stdout: '', stderr: String(e.message) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
    child.stdin.end(input);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function parseOut(r: ToolResult): any {
  const last = r.stdout.trim().split('\n').pop() || '';
  try { return JSON.parse(last); } catch { return null; }
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function unavailable(res: ServerResponse): void {
  sendJson(res, 404, { error: 'backups_unavailable', message: 'Backups are part of the Parley box.' });
}

/** Tool failures carry {ok:false, error} on stdout (exit 3) — a person-facing sentence. */
function toolError(res: ServerResponse, r: ToolResult, status = 500): void {
  const out = parseOut(r);
  const message = (out && typeof out.error === 'string' && out.error) || 'The backup tool failed.';
  if (!out?.error) console.warn(`[backup] tool exited ${r.code}: ${r.stderr.trim().split('\n').pop()?.slice(0, 200) ?? ''}`);
  sendJson(res, r.code === 3 ? 400 : status, { error: 'backup_error', message });
}

/** GET /api/parley/backup */
export async function handleBackupStatus(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!backupsAvailable()) return unavailable(res);
  const r = await runTool(['status', '--json']);
  const out = parseOut(r);
  if (r.code !== 0 || !out) return toolError(res, r);
  sendJson(res, 200, out);
}

/** POST /api/parley/backup/run */
export async function handleBackupRun(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!backupsAvailable()) return unavailable(res);
  const r = await runTool(['run', '--reason', 'manual', '--detach']);
  const out = parseOut(r);
  if (r.code !== 0 || !out) return toolError(res, r);
  if (out.busy) return sendJson(res, 409, { error: 'busy', message: 'A backup is already running.' });
  console.log('[backup] manual backup started');
  sendJson(res, 202, { ok: true, started: true });
}

// ── the download ticket ───────────────────────────────────────────────
// The download is a plain navigation (a multi-GB file must stream to disk, not
// into page memory), and a navigation can carry no custom header. So the page
// first asks for a ticket with one (which a foreign page cannot send without a
// preflight this proxy refuses), then navigates with it. A link on another site
// has no ticket; review finding 2.
const TICKET_TTL_MS = 60_000;
const tickets = new Map<string, number>();

function issueTicket(): string {
  const now = Date.now();
  for (const [t, exp] of tickets) if (exp < now) tickets.delete(t);
  const t = randomBytes(24).toString('base64url');
  tickets.set(t, now + TICKET_TTL_MS);
  return t;
}

function takeTicket(t: string | null): boolean {
  if (!t) return false;
  const now = Date.now();
  for (const [known, exp] of tickets) {
    if (known.length === t.length && timingSafeEqual(Buffer.from(known), Buffer.from(t))) {
      tickets.delete(known);
      return exp >= now;
    }
  }
  return false;
}

function notSameOrigin(res: ServerResponse): void {
  sendJson(res, 403, { error: 'same_origin_required', message: 'Only Parley itself can ask for this.' });
}

/** POST /api/parley/backup/download-ticket */
export async function handleDownloadTicket(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!backupsAvailable()) return unavailable(res);
  if (!sameOriginStrict(req)) return notSameOrigin(res);
  if (req.headers['x-parley-intent'] !== 'download-backup') {
    return sendJson(res, 400, { error: 'confirm_required', message: 'Downloading a backup needs an explicit request.' });
  }
  const ticket = issueTicket();
  sendJson(res, 200, { ticket, url: `/api/parley/backup/download?ticket=${ticket}`, expires_in_s: TICKET_TTL_MS / 1000 });
}

/** GET /api/parley/backup/download?ticket=T — streams `backup.py export` (a tar of the
 *  encrypted restic repository + a README). Holds the tool's run lock while it streams,
 *  so no backup or prune changes the repository mid-download.
 *
 *  The response only ENDS when the exporter exits 0 (review finding 8): stdout is piped
 *  with end:false, and a non-zero exit destroys the connection mid-body, so the browser
 *  marks the download FAILED instead of saving a truncated archive as complete. */
export async function handleBackupDownload(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!backupsAvailable()) return unavailable(res);
  if (!sameOriginStrict(req)) return notSameOrigin(res);
  const ticket = new URL(req.url || '/', 'http://x').searchParams.get('ticket');
  if (!takeTicket(ticket)) {
    return sendJson(res, 403, { error: 'ticket_required', message: 'Start the download from Settings › Storage › Backups.' });
  }
  const cmd = command()!;
  const child = spawn(cmd[0], [...cmd.slice(1), 'export'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  let started = false;
  child.stderr.on('data', (d) => { stderr += d; });
  const stamp = new Date().toISOString().slice(0, 10);
  child.stdout.once('data', (first: Buffer) => {
    started = true;
    res.writeHead(200, {
      'content-type': 'application/x-tar',
      // The name says what and when — never anything secret.
      'content-disposition': `attachment; filename="parley-backup-${stamp}.tar"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.write(first);
    child.stdout.pipe(res, { end: false });
  });
  req.on('close', () => { if (!res.writableEnded) child.kill('SIGTERM'); });
  child.on('error', (e) => { if (!started) sendJson(res, 500, { error: 'backup_error', message: String(e.message) }); });
  child.on('close', (code, signal) => {
    if (started) {
      if (code === 0) {
        // 'close' follows the end of stdout, so every byte has been handed to res.
        res.end();
        console.log('[backup] backup downloaded');
      } else {
        console.warn(`[backup] download FAILED part-way (exit ${code ?? signal}); the connection is cut so the file is not complete`);
        res.destroy(new Error('export failed'));
      }
      return;
    }
    if (code === EX_BUSY) return sendJson(res, 409, { error: 'busy', message: 'A backup is running. Try again when it has finished.' });
    sendJson(res, 404, { error: 'no_backup', message: stderr.trim() || 'There is no backup to download yet.' });
  });
}

/** POST /api/parley/backup/recovery-key — deliberate: the client must say so in a header
 *  (a cross-site form or <img> cannot set one, and a custom header forces a CORS preflight
 *  this proxy does not grant to other origins). Never cached, never logged. */
export async function handleRecoveryKeyShow(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!backupsAvailable()) return unavailable(res);
  if (!sameOriginStrict(req)) return notSameOrigin(res);
  if (req.headers['x-parley-intent'] !== 'show-recovery-key') {
    return sendJson(res, 400, { error: 'confirm_required', message: 'Showing the recovery key needs an explicit request.' });
  }
  const r = await runTool(['key', 'show']);
  const out = parseOut(r);
  if (r.code !== 0 || !out?.key) return toolError(res, r);
  console.log('[backup] recovery key shown');
  sendJson(res, 200, { key: out.key });
}

/** POST /api/parley/backup/recovery-key/saved */
export async function handleRecoveryKeySaved(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!backupsAvailable()) return unavailable(res);
  const r = await runTool(['key', 'ack']);
  const out = parseOut(r);
  if (r.code !== 0 || !out) return toolError(res, r);
  sendJson(res, 200, out);
}

/** POST /api/parley/backup/destinations — validation (a cheap read, then the repository's
 *  creation) can take a while on a slow endpoint. */
export async function handleDestinationAdd(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!backupsAvailable()) return unavailable(res);
  const raw = await readBody(req);
  if (raw === null) return sendJson(res, 413, { error: 'too_large' });
  let body: any;
  try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { error: 'invalid_body' }); }
  if (!body || typeof body !== 'object' || typeof body.kind !== 'string') return sendJson(res, 400, { error: 'invalid_body', message: 'kind is required' });
  const r = await runTool(['dest-add'], JSON.stringify(body), 240_000);
  const out = parseOut(r);
  if (r.code !== 0 || !out?.ok) return toolError(res, r);
  console.log(`[backup] destination added (${body.kind})`);
  sendJson(res, 200, out);
}

/** DELETE /api/parley/backup/destinations/{id} */
export async function handleDestinationRemove(_req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
  if (!backupsAvailable()) return unavailable(res);
  if (!DEST_ID_RE.test(id)) return sendJson(res, 400, { error: 'invalid_id' });
  const r = await runTool(['dest-remove', id]);
  const out = parseOut(r);
  if (r.code !== 0 || !out?.ok) return toolError(res, r, 404);
  console.log('[backup] destination removed');
  sendJson(res, 200, out);
}

/** Route table for server.ts. Returns true when it handled the request. */
export function routeBackup(req: IncomingMessage, res: ServerResponse): boolean {
  const url = (req.url || '').split('?')[0];
  if (!url.startsWith('/api/parley/backup')) return false;
  const m = req.method;
  if (m === 'GET' && url === '/api/parley/backup') { void handleBackupStatus(req, res); return true; }
  if (m === 'POST' && url === '/api/parley/backup/run') { void handleBackupRun(req, res); return true; }
  if (m === 'POST' && url === '/api/parley/backup/download-ticket') { void handleDownloadTicket(req, res); return true; }
  if (m === 'GET' && url === '/api/parley/backup/download') { void handleBackupDownload(req, res); return true; }
  if (m === 'POST' && url === '/api/parley/backup/recovery-key') { void handleRecoveryKeyShow(req, res); return true; }
  if (m === 'POST' && url === '/api/parley/backup/recovery-key/saved') { void handleRecoveryKeySaved(req, res); return true; }
  if (m === 'POST' && url === '/api/parley/backup/destinations') { void handleDestinationAdd(req, res); return true; }
  const del = m === 'DELETE' && url.match(/^\/api\/parley\/backup\/destinations\/([^/]+)$/);
  if (del) { void handleDestinationRemove(req, res, decodeURIComponent(del[1])); return true; }
  return false;
}
