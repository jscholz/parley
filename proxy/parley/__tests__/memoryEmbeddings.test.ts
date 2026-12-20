// Memory embeddings routes (proxy/parley/memoryEmbeddings.ts): a thin door to the
// box's embedding tool. A stand-in tool records its argv and stdin, so these tests
// pin what crosses the door: a key only on stdin, the tool's catalogue filtered to
// the shapes the wizard renders, a decision the tool asks for passed through, a
// refusal as the tool's own sentence, and no tool → no Memory step at all.
// Strip-only TS: no enums / parameter properties.
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { memoryForSetup, routeMemoryEmbeddings, saneMemoryStatus, setMemoryCommandForTests } from '../memoryEmbeddings.ts';

let dir = '';
let server: http.Server;
let base = '';

const FAKE_TOOL = `
const fs = require('fs');
const args = process.argv.slice(2);
const dir = process.env.FAKE_MEM_DIR;
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  fs.appendFileSync(dir + '/calls.jsonl', JSON.stringify({ args, input }) + '\\n');
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  const off = fs.existsSync(dir + '/off');
  switch (args[0]) {
    case 'status': out({
      available: true, enabled: !off, active: { option: 'cpu', label: 'On this computer (CPU)', model: 'BAAI/bge-small-en-v1.5', dims: 384 },
      bank: { memories: 12, dims: 384, mismatch: false }, job: null, gpu: { visible: false, usable: false },
      secret_env: 'OPENAI_API_KEY',
      options: [
        { id: 'cpu', group: 'this-computer', label: 'On this computer (CPU)', kind: 'endpoint', fields: [], available: true, state: 'current', recommended: true },
        { id: 'server', group: 'elsewhere', label: 'An embedding server you already run', kind: 'endpoint', available: true,
          fields: [{ name: 'base_url', label: 'Base URL', type: 'url', required: true }, { name: 'BAD NAME', label: 'x', type: 'text' },
                   { name: 'api_key', label: 'API key (optional)', type: 'secret', required: false, help_url: 'javascript:alert(1)' }] },
        { id: 'junk' },
      ] }); break;
    case 'choose': {
      const b = JSON.parse(input || '{}');
      if (b.values && b.values.base_url === 'http://bad') { out({ ok: false, error: 'The server did not embed a test sentence: connection refused' }); process.exit(3); }
      if (!b.reindex) { out({ ok: false, needs_confirm: { kind: 'reindex', count: 12, message: '12 memories will be re-indexed', actions: [{ id: 'rebuild', label: 'Re-index and switch' }] } }); break; }
      out({ ok: true, changed: true, job: { phase: 'queued' }, message: 'Re-indexing 12 memories' }); break;
    }
    case 'cancel': out({ ok: true, cancelled: true }); break;
    default: process.exit(1);
  }
});
`;

async function req(method: string, p: string, body?: string): Promise<{ status: number; json: any; raw: string }> {
  const r = await fetch(base + p, { method, body, headers: body ? { 'content-type': 'application/json' } : {} });
  const raw = await r.text();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { /* not JSON */ }
  return { status: r.status, json, raw };
}

async function calls(): Promise<Array<{ args: string[]; input: string }>> {
  const raw = await fs.readFile(path.join(dir, 'calls.jsonl'), 'utf8').catch(() => '');
  return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

before(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'parley-memory-'));
  await fs.writeFile(path.join(dir, 'tool.cjs'), FAKE_TOOL);
  process.env.FAKE_MEM_DIR = dir;
  setMemoryCommandForTests([process.execPath, path.join(dir, 'tool.cjs')]);
  server = http.createServer((rq, rs) => { if (!routeMemoryEmbeddings(rq, rs)) { rs.writeHead(404); rs.end(); } });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
after(async () => {
  setMemoryCommandForTests(null);
  await new Promise<void>((r) => server.close(() => r()));
  await fs.rm(dir, { recursive: true, force: true });
});

test('status: the catalogue reaches the browser only in the shapes the wizard renders', async () => {
  const r = await req('GET', '/api/parley/memory/embeddings');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.options.map((o: any) => o.id), ['cpu', 'server'], 'an option without fields is dropped');
  const server = r.json.options[1];
  assert.deepEqual(server.fields.map((f: any) => f.name), ['base_url', 'api_key'], 'a field name that is not a plain identifier is dropped');
  assert.equal(server.fields[1].help_url, undefined, 'only https help links');
  assert.equal(r.json.options[0].recommended, true);
  assert.equal(r.json.bank.memories, 12);
  assert.ok(!r.raw.includes('secret_env'), 'unknown top-level keys from the tool do not pass');
});

test('choose: the key goes to the tool on stdin, never on its command line; a decision is passed through', async () => {
  const secret = 'sk-own-server-9f8e7d';
  const ask = await req('POST', '/api/parley/setup/memory', JSON.stringify({ option_id: 'server', values: { base_url: 'http://h:1/v1', api_key: secret, model: 'm' } }));
  assert.equal(ask.status, 200);
  assert.equal(ask.json.needs_confirm.kind, 'reindex');
  const go = await req('POST', '/api/parley/setup/memory', JSON.stringify({ option_id: 'server', values: { base_url: 'http://h:1/v1', api_key: secret, model: 'm' }, reindex: 'rebuild', confirm: 'Tok_issued-by-the-tool' }));
  assert.equal(go.status, 200);
  assert.equal(go.json.changed, true);
  assert.ok(!go.raw.includes(secret));
  const chooses = (await calls()).filter((c) => c.args[0] === 'choose');
  assert.ok(chooses.every((c) => c.args.length === 1), 'nothing but the subcommand on the command line');
  assert.equal(JSON.parse(chooses[1].input).values.api_key, secret);
  assert.equal(JSON.parse(chooses[1].input).reindex, 'rebuild');
  assert.equal(JSON.parse(chooses[1].input).confirm, 'Tok_issued-by-the-tool', 'the confirm token reaches the tool (review finding 3)');
  const odd = await req('POST', '/api/parley/setup/memory', JSON.stringify({ option_id: 'cpu', reindex: 'drop-everything', confirm: 'bad token with spaces', values: { 'A B': 'x' } }));
  assert.equal(odd.status, 200);
  const last = JSON.parse((await calls()).filter((c) => c.args[0] === 'choose').pop()!.input);
  assert.equal(last.reindex, undefined, 'only keep / rebuild are passed on');
  assert.equal(last.confirm, undefined);
  assert.deepEqual(last.values, {});
});

test('a refusal is the tool\'s own sentence, as a 400', async () => {
  const r = await req('POST', '/api/parley/setup/memory', JSON.stringify({ option_id: 'server', values: { base_url: 'http://bad', model: 'm' } }));
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /did not embed a test sentence/);
  assert.equal((await req('POST', '/api/parley/setup/memory', '{"values":{}}')).status, 400);
  assert.equal((await req('POST', '/api/parley/setup/memory', 'not json')).status, 400);
});

test('cancel goes to the tool', async () => {
  const r = await req('POST', '/api/parley/memory/embeddings/cancel', '{}');
  assert.equal(r.status, 200);
  assert.equal(r.json.cancelled, true);
});

test('the setup document gets a memory part only on a box with memory on', async () => {
  const on = await memoryForSetup();
  assert.ok(on && on.options.length === 2);
  await fs.writeFile(path.join(dir, 'off'), '1');
  try {
    setMemoryCommandForTests([process.execPath, path.join(dir, 'tool.cjs')]);   // drops the short cache
    assert.equal(await memoryForSetup(), null);
  } finally { await fs.rm(path.join(dir, 'off')); }
  assert.equal(saneMemoryStatus({ available: false }), null);
});

test('no tool (not a Parley box): 404s, and no memory part', async () => {
  setMemoryCommandForTests(null);
  const prev = process.env.PARLEY_MEMORY_CMD;
  delete process.env.PARLEY_MEMORY_CMD;
  try {
    assert.equal((await req('GET', '/api/parley/memory/embeddings')).status, 404);
    assert.equal((await req('POST', '/api/parley/setup/memory', '{"option_id":"cpu"}')).status, 404);
    assert.equal(await memoryForSetup(), null);
  } finally {
    if (prev !== undefined) process.env.PARLEY_MEMORY_CMD = prev;
    setMemoryCommandForTests([process.execPath, path.join(dir, 'tool.cjs')]);
  }
});
