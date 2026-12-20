// Memory embeddings — the setup wizard's Memory step and Settings › Agent › Memory
// (the Parley box; docker/README.md "Memory" › "Choosing the embedding model").
//
// A thin door to the box's embedding tool (PARLEY_MEMORY_CMD; the box sets it to
// `python /opt/parley-box/memory/embeddings.py`). The tool declares the catalogue
// (which ways to embed exist on this box, which one is in use, whether a GPU is
// usable, which keys are already saved), checks a choice against the real
// endpoint, and runs the change — model download, re-index, swap — as a
// background job under s6. Nothing about a provider is written here, the same
// way the Voice step's catalogue comes from the audio bridge. Without
// PARLEY_MEMORY_CMD (any install that is not the box) the routes answer 404 and
// the status document has no `memory` part, so the wizard has no Memory step.
//
//   GET  /api/parley/memory/embeddings          the tool's status (never a key)
//   POST /api/parley/setup/memory               {option_id, values, model?, reindex?, confirm?}
//                                               → {ok, job, message} | {ok:false, needs_confirm} | 400
//   POST /api/parley/memory/embeddings/cancel   stop a change before its swap
//
// A key typed in the wizard goes to the tool's stdin, never onto a command line,
// and is never logged or echoed back.

import { spawn } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';

const MAX_BODY = 64 * 1024;
const FIELD_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;

let cmdOverride: string[] | null = null;
/** Tests point the routes at a stand-in tool. */
export function setMemoryCommandForTests(cmd: string[] | null): void { cmdOverride = cmd; cache = null; }

function command(): string[] | null {
  if (cmdOverride) return cmdOverride;
  const raw = (process.env.PARLEY_MEMORY_CMD || '').trim();
  return raw ? raw.split(/\s+/) : null;
}

export function memoryChoiceAvailable(): boolean { return command() !== null; }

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

function parseOut(r: ToolResult): any {
  const last = r.stdout.trim().split('\n').pop() || '';
  try { return JSON.parse(last); } catch { return null; }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

// ── the catalogue, as the browser may see it ──────────────────────────

export interface MemoryOptionView {
  id: string; group: string; label: string; description: string; kind: 'api-key' | 'endpoint';
  fields: Array<{ name: string; label: string; type: 'secret' | 'text' | 'url'; required: boolean; placeholder?: string; help_url?: string }>;
  available: boolean; state: 'current' | 'pending' | null; recommended: boolean; key_saved: boolean;
  note?: string; caveats?: string[]; model_choices?: string[]; default_model?: string; dims?: number; model?: string;
}

const str = (v: unknown, max = 400): string => (typeof v === 'string' ? v.slice(0, max) : '');

/** Only the shapes the wizard renders; anything else the tool says is dropped. */
export function saneMemoryStatus(raw: any): any | null {
  if (!raw || typeof raw !== 'object' || raw.available !== true) return null;
  const options: MemoryOptionView[] = [];
  for (const o of Array.isArray(raw.options) ? raw.options : []) {
    if (!o || typeof o.id !== 'string' || !Array.isArray(o.fields)) continue;
    options.push({
      id: o.id, group: str(o.group, 40) || 'other', label: str(o.label, 120) || o.id, description: str(o.description),
      kind: o.kind === 'api-key' ? 'api-key' : 'endpoint',
      fields: o.fields.filter((f: any) => f && typeof f.name === 'string' && FIELD_NAME_RE.test(f.name)).map((f: any) => ({
        name: f.name, label: str(f.label, 80) || f.name,
        type: f.type === 'secret' || f.type === 'url' ? f.type : 'text', required: f.required === true,
        ...(f.placeholder ? { placeholder: str(f.placeholder, 120) } : {}),
        ...(typeof f.help_url === 'string' && /^https:\/\//.test(f.help_url) ? { help_url: f.help_url } : {}),
      })),
      available: o.available !== false, state: o.state === 'current' || o.state === 'pending' ? o.state : null,
      recommended: o.recommended === true, key_saved: o.key_saved === true,
      ...(o.note ? { note: str(o.note, 200) } : {}),
      ...(Array.isArray(o.caveats) && o.caveats.length ? { caveats: o.caveats.map((c: unknown) => str(c)).filter(Boolean) } : {}),
      ...(Array.isArray(o.model_choices) && o.model_choices.length ? { model_choices: o.model_choices.map((m: unknown) => str(m, 120)).filter(Boolean) } : {}),
      ...(o.default_model ? { default_model: str(o.default_model, 120) } : {}),
      ...(Number.isFinite(o.dims) ? { dims: o.dims } : {}),
      ...(o.model ? { model: str(o.model, 120) } : {}),
    });
  }
  return {
    available: true, enabled: raw.enabled !== false, managed_by_env: raw.managed_by_env === true,
    active: raw.active && typeof raw.active === 'object' ? raw.active : null,
    bank: raw.bank && typeof raw.bank === 'object' ? raw.bank : null,
    job: raw.job && typeof raw.job === 'object' ? raw.job : null,
    gpu: raw.gpu && typeof raw.gpu === 'object' ? raw.gpu : null,
    ...(raw.warning ? { warning: str(raw.warning) } : {}),
    options,
  };
}

let cache: { at: number; value: any | null } | null = null;
const CACHE_MS = 1_500;

/** The tool's status, briefly cached (the status document and Settings both ask). null = no tool or it failed. */
export async function memoryStatus(fresh = false): Promise<any | null> {
  if (!memoryChoiceAvailable()) return null;
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const r = await runTool(['status']);
  const out = r.code === 0 ? saneMemoryStatus(parseOut(r)) : null;
  if (r.code !== 0) console.warn(`[memory] embeddings status failed (exit ${r.code}): ${r.stderr.trim().split('\n').pop()?.slice(0, 200) ?? ''}`);
  cache = { at: Date.now(), value: out };
  return out;
}

/** The `memory` part of the setup status document: only on a box with memory on. */
export async function memoryForSetup(): Promise<any | null> {
  const st = await memoryStatus();
  return st && st.enabled && st.options.length ? st : null;
}

// ── routes ────────────────────────────────────────────────────────────

function unavailable(res: ServerResponse): void {
  sendJson(res, 404, { error: { message: 'Choosing the memory model is part of the Parley box.' } });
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

function toolError(res: ServerResponse, r: ToolResult): void {
  const out = parseOut(r);
  if (out && typeof out.error === 'string') return sendJson(res, r.code === 3 ? 400 : 500, { error: { message: out.error } });
  console.warn(`[memory] embeddings tool exited ${r.code}: ${r.stderr.trim().split('\n').pop()?.slice(0, 200) ?? ''}`);
  sendJson(res, 500, { error: { message: 'The memory tool failed.' } });
}

/** GET /api/parley/memory/embeddings */
export async function handleMemoryEmbeddings(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!memoryChoiceAvailable()) return unavailable(res);
  const st = await memoryStatus(true);
  if (!st) return sendJson(res, 500, { error: { message: 'The memory tool did not answer.' } });
  sendJson(res, 200, st);
}

/** POST /api/parley/setup/memory — probing a remote endpoint can take a while. */
export async function handleSetupMemory(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!memoryChoiceAvailable()) return unavailable(res);
  const raw = await readBody(req);
  if (raw === null) return sendJson(res, 413, { error: { message: 'too large' } });
  let body: any;
  try { body = JSON.parse(raw || '{}'); } catch { return sendJson(res, 400, { error: { message: 'body is not valid JSON' } }); }
  if (!body || typeof body !== 'object' || typeof body.option_id !== 'string') {
    return sendJson(res, 400, { error: { message: 'option_id is required' } });
  }
  const values: Record<string, string> = {};
  if (body.values && typeof body.values === 'object') {
    for (const [k, v] of Object.entries(body.values)) if (FIELD_NAME_RE.test(k) && typeof v === 'string') values[k] = v.slice(0, 2048);
  }
  const payload = {
    option_id: body.option_id, values,
    ...(typeof body.model === 'string' && body.model ? { model: body.model.slice(0, 200) } : {}),
    ...(body.reindex === 'keep' || body.reindex === 'rebuild' ? { reindex: body.reindex } : {}),
    // The token the tool issued with its question; it decides whether the decision is valid.
    ...(typeof body.confirm === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.confirm) ? { confirm: body.confirm } : {}),
  };
  const r = await runTool(['choose'], JSON.stringify(payload), 150_000);
  cache = null;
  const out = parseOut(r);
  if (r.code !== 0 || !out) return toolError(res, r);
  if (out.changed) console.log(`[memory] embedding change started (${payload.option_id})`);
  sendJson(res, 200, out);
}

/** POST /api/parley/memory/embeddings/cancel */
export async function handleMemoryCancel(_req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!memoryChoiceAvailable()) return unavailable(res);
  const r = await runTool(['cancel']);
  cache = null;
  const out = parseOut(r);
  if (r.code !== 0 || !out) return toolError(res, r);
  sendJson(res, 200, out);
}

/** Route table for server.ts. Returns true when it handled the request. */
export function routeMemoryEmbeddings(req: IncomingMessage, res: ServerResponse): boolean {
  const url = (req.url || '').split('?')[0];
  const m = req.method;
  if (m === 'GET' && url === '/api/parley/memory/embeddings') { void handleMemoryEmbeddings(req, res); return true; }
  if (m === 'POST' && url === '/api/parley/memory/embeddings/cancel') { void handleMemoryCancel(req, res); return true; }
  if (m === 'POST' && url === '/api/parley/setup/memory') { void handleSetupMemory(req, res); return true; }
  return false;
}
