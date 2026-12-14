// Parley proxy — the agent's own text files: built-in memory and SKILL.md.
//
//   GET /api/parley/memory              → upstream GET /v1/memory
//   GET /api/parley/memory/{id}         → upstream GET /v1/memory/{id}
//   PUT /api/parley/memory/{id}         → upstream PUT /v1/memory/{id}     {content, base_hash}
//   GET /api/parley/skills/file?name=   → upstream GET /v1/skills/file?name=
//   PUT /api/parley/skills/file?name=   → upstream PUT /v1/skills/file?name= {content, base_hash}
//
// Thin forward, same shape as jobs.ts: the agent decides which files exist,
// which may be written, and whether a write still applies (409 when the file
// changed since `base_hash`). Its status and body pass through untouched so
// the editor can show the agent's own reason. The proxy never touches a file.
import { getUpstream } from './index.ts';
import { UpstreamHTTPError } from './upstream.ts';

/** The agent caps a file at 256 KB; JSON escaping can triple that. */
const MAX_BODY_BYTES = 1024 * 1024;
const MEMORY_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;

function json(res: any, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function forwardError(res: any, e: any, what: string) {
  if (e instanceof UpstreamHTTPError) {
    json(res, e.status, e.body ?? { error: { message: e.message } });
    return;
  }
  console.warn(`[parley] ${what} failed:`, e?.message);
  json(res, 502, { error: { message: e?.message || 'upstream error' } });
}

function requireUpstream(res: any) {
  const upstream = getUpstream();
  if (!upstream) json(res, 503, { error: 'parley_platform_unconfigured' });
  return upstream;
}

/** `{content, base_hash}` or undefined after answering 4xx. */
async function readEdit(req: any, res: any): Promise<{ content: string; base_hash: string } | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) { json(res, 413, { error: { type: 'too_large', message: 'That file is too large to save from here.' } }); return undefined; }
    chunks.push(Buffer.from(chunk));
  }
  let body: any;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); }
  catch { json(res, 400, { error: { message: 'invalid json' } }); return undefined; }
  if (typeof body?.content !== 'string' || typeof body?.base_hash !== 'string' || !body.base_hash) {
    json(res, 400, { error: { message: 'body must be {content: string, base_hash: string}' } });
    return undefined;
  }
  return { content: body.content, base_hash: body.base_hash };
}

function unsupported(res: any, what: string) {
  json(res, 404, { error: { message: `agent does not implement ${what}` } });
}

function skillName(req: any, res: any): string | undefined {
  const name = new URL(req.url, 'http://x').searchParams.get('name') || '';
  if (name && name.length <= 512) return name;
  json(res, 400, { error: { message: 'name is required' } });
  return undefined;
}

function memoryId(res: any, id: string): boolean {
  if (MEMORY_ID_RE.test(id)) return true;
  json(res, 400, { error: { message: 'invalid memory file id' } });
  return false;
}

/** GET /api/parley/memory */
export async function handleParleyMemoryList(_req: any, res: any) {
  const upstream = requireUpstream(res); if (!upstream) return;
  try {
    const payload = upstream.listMemoryFiles ? await upstream.listMemoryFiles() : null;
    if (payload === null) { unsupported(res, '/v1/memory'); return; }
    json(res, 200, payload);
  } catch (e: any) { forwardError(res, e, 'memory list'); }
}

/** GET /api/parley/memory/{id} */
export async function handleParleyMemoryRead(_req: any, res: any, id: string) {
  const upstream = requireUpstream(res); if (!upstream) return;
  if (!memoryId(res, id)) return;
  if (!upstream.readMemoryFile) { unsupported(res, '/v1/memory'); return; }
  try { json(res, 200, await upstream.readMemoryFile(id)); }
  catch (e: any) { forwardError(res, e, `memory read ${id}`); }
}

/** PUT /api/parley/memory/{id} */
export async function handleParleyMemoryWrite(req: any, res: any, id: string) {
  const upstream = requireUpstream(res); if (!upstream) return;
  if (!memoryId(res, id)) return;
  if (!upstream.writeMemoryFile) { unsupported(res, '/v1/memory'); return; }
  const edit = await readEdit(req, res); if (!edit) return;
  try { json(res, 200, await upstream.writeMemoryFile(id, edit)); }
  catch (e: any) { forwardError(res, e, `memory write ${id}`); }
}

/** GET /api/parley/skills/file?name= */
export async function handleParleySkillFileRead(req: any, res: any) {
  const upstream = requireUpstream(res); if (!upstream) return;
  const name = skillName(req, res); if (!name) return;
  if (!upstream.readSkillFile) { unsupported(res, '/v1/skills/file'); return; }
  try { json(res, 200, await upstream.readSkillFile(name)); }
  catch (e: any) { forwardError(res, e, 'skill file read'); }
}

/** PUT /api/parley/skills/file?name= */
export async function handleParleySkillFileWrite(req: any, res: any) {
  const upstream = requireUpstream(res); if (!upstream) return;
  const name = skillName(req, res); if (!name) return;
  if (!upstream.writeSkillFile) { unsupported(res, '/v1/skills/file'); return; }
  const edit = await readEdit(req, res); if (!edit) return;
  try { json(res, 200, await upstream.writeSkillFile(name, edit)); }
  catch (e: any) { forwardError(res, e, 'skill file write'); }
}
