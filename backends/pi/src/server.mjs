import http from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAgentSession, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Conversations, directories } from './conversations.mjs';
import { randomId, runTurn } from './turn.mjs';

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function readBody(req) {
  let raw = '';
  req.setEncoding('utf8');
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2_000_000) reject(413, 'body too large');
  }
  try { return JSON.parse(raw) ?? {}; }
  catch { reject(400, 'body is not valid JSON'); }
}

function prompt(body) {
  if (body.attachments?.length) reject(400, 'Pi adapter does not support attachments');
  if (body.conversation != null && body.previous_response_id != null)
    reject(400, 'conversation and previous_response_id are mutually exclusive');
  let input = body.input;
  if (Array.isArray(input)) {
    input = input.filter(m => ['user', 'system'].includes(m?.role)).flatMap(m => {
      if (!Array.isArray(m.content)) return typeof m.content === 'string' ? [m.content] : [];
      return m.content.map(b => {
        if (typeof b?.text !== 'string') reject(400, 'only text input is supported');
        return b.text;
      });
    }).join('\n\n');
  }
  if (typeof input !== 'string' || !input.trim()) reject(400, 'input text is required');
  return input;
}

function stream(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream', 'cache-control': 'no-cache',
    'x-accel-buffering': 'no', connection: 'keep-alive',
  });
  res.flushHeaders();
}

export function createServer({ paths, token, factory, model }) {
  if (!token?.trim()) throw new Error('PARLEY_PLATFORM_TOKEN is required');
  const chats = new Conversations(paths);
  return http.createServer(async (req, res) => {
    try {
      if (req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1] !== token)
        reject(401, 'invalid bearer token');
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      const get = req.method === 'GET';
      const limit = (fallback, max) => Math.max(1, Math.min(max,
        Number.parseInt(searchParams.get('limit') ?? String(fallback), 10) || fallback));

      if (get && ['/health', '/healthz', '/v1/health'].includes(pathname))
        return json(res, 200, { status: 'ok', llm: model });
      if (get && pathname === '/v1/events') {
        stream(res);
        res.write('retry: 1000\n\n');
        const timer = setInterval(() => res.write(': keepalive\n\n'), 15000);
        res.once('close', () => clearInterval(timer));
        return;
      }
      if (get && pathname === '/v1/conversations')
        return json(res, 200, { object: 'list', data: chats.list(limit(50, 200)) });

      const match = pathname.match(/^\/v1\/conversations\/([^/]+)(?:\/(items)(?:\/(\d+))?)?$/);
      if (match) {
        const id = decodeURIComponent(match[1]);
        const patch = req.method === 'PATCH' && !match[2];
        const title = patch ? (await readBody(req)).title : undefined;
        if (!chats.files.has(id)) reject(404, 'conversation not found');
        if (get && match[2]) {
          const rows = chats.items(id);
          if (match[3]) {
            const row = rows[Number(match[3])];
            if (!row) reject(404, 'item not found');
            return json(res, 200, row);
          }
          const before = Number(searchParams.get('before') ?? rows.length);
          const end = Number.isInteger(before) ? Math.max(0, Math.min(before, rows.length)) : rows.length;
          const start = Math.max(0, end - limit(200, 500));
          const data = rows.slice(start, end);
          return json(res, 200, {
            object: 'list', data, first_id: data[0]?.id ?? null,
            has_more: start > 0, turn_active: chats.active.has(id),
          });
        }
        if (chats.active.has(id)) reject(409, 'conversation busy');
        if (patch) {
          if (typeof title !== 'string') reject(400, 'title must be a string');
          chats.open(id).appendSessionInfo(title);
          return json(res, 200, { ok: true, title });
        }
        if (!match[2] && req.method === 'DELETE') {
          chats.delete(id);
          return json(res, 200, { ok: true });
        }
      }

      if (req.method !== 'POST' || pathname !== '/v1/responses') reject(404, 'route not found');
      const body = await readBody(req);
      const input = prompt(body);
      const id = body.previous_response_id != null
        ? chats.responses.get(body.previous_response_id)
        : body.conversation ?? randomId('anon:');
      if (id == null) reject(404, 'response not found');
      if (typeof id !== 'string' || !id.trim()) reject(400, 'invalid conversation');
      if (chats.active.has(id)) reject(409, 'conversation busy');
      chats.active.add(id);
      try {
        const emit = (type, fields) => {
          if (body.stream) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
        };
        if (body.stream) stream(res);
        const result = await runTurn({ chats, id, input, factory, model, emit });
        if (body.stream) res.end();
        else if (result.error) json(res, 500, { error: result.error });
        else json(res, 200, result);
      } finally {
        chats.active.delete(id);
      }
    } catch (err) {
      if (res.headersSent) return res.end();
      const status = err.status ?? (err instanceof URIError ? 400 : 500);
      const type = status === 401 ? 'authentication_error' : status === 500 ? 'server_error' : 'invalid_request_error';
      json(res, status, { error: { type, message: status === 500 ? 'Pi session operation failed' : err.message } });
    }
  });
}

export async function configuredServer(env) {
  const paths = directories(env);
  const { PI_PROVIDER: provider, PI_MODEL: name } = env;
  if (!provider || !name) throw new Error('Set PI_PROVIDER and PI_MODEL');
  const agentDir = join(paths.home, 'agent');
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: resolve(env.PI_MODELS_PATH || join(agentDir, 'models.json')),
  });
  const model = modelRuntime.getModel(provider, name);
  if (!model) throw new Error(`Unknown Pi model ${provider}/${name}`);
  return createServer({
    paths, token: env.PARLEY_PLATFORM_TOKEN, model: provider + '/' + name,
    factory: sessionManager => createAgentSession({
      cwd: paths.cwd, agentDir, modelRuntime, model, sessionManager,
    }),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await configuredServer(process.env);
  server.listen(Number(process.env.AGENT_PORT ?? 4001), '127.0.0.1', () => {
    console.log('Pi listening on 127.0.0.1:' + server.address().port);
  });
}
