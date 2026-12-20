import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
import { duplexPair } from 'node:stream';
import { once } from 'node:events';
import { createServer } from '../src/server.mjs';
import { directories } from '../src/conversations.mjs';

function temporary(t) {
  const home = mkdtempSync(join(import.meta.dirname, 'data-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function fake(manager) {
  let emit;
  return { session: {
    subscribe(listener) { emit = listener; return () => { emit = null; }; },
    dispose() { assert.equal(emit, null); },
    async prompt(input) {
      if (input === 'fail') throw new Error('private provider details');
      const prior = manager.getBranch().filter(e => e.message?.role === 'user').length;
      function finish(role, content, fields) {
        const message = { role, content, timestamp: Date.now(), ...fields };
        manager.appendMessage(message);
        emit({ type: 'message_end', message });
      }
      finish('user', input);
      if (input === 'tool') {
        const args = { command: 'pwd' };
        const tool = { toolCallId: 'abc', toolName: 'bash' };
        finish('assistant', [{ type: 'toolCall', name: 'bash', arguments: args, id: 'abc' }]);
        emit({ type: 'tool_execution_start', ...tool, args });
        const content = [{ type: 'text', text: manager.getCwd() }];
        emit({ type: 'tool_execution_end', ...tool, result: { content }, isError: false });
        finish('toolResult', content, tool);
      }
      const chunks = [String(prior), ': ' + input];
      for (const delta of chunks)
        emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
      finish('assistant', [{ type: 'text', text: chunks.join('') }]);
    },
  } };
}

async function fixture(t, home = temporary(t)) {
  const paths = directories({ PARLEY_PI_HOME: home });
  const server = createServer({ paths, token: 'test', model: 'fake', factory: fake });
  server.listen(0, '127.0.0.1');
  try { await once(server, 'listening'); }
  catch (err) {
    if (err.code !== 'EPERM') throw err;
    t.diagnostic('Loopback blocked, using in-memory HTTP sockets');
  }
  t.after(() => server.close());

  function createConnection() {
    const [client, peer] = duplexPair();
    server.emit('connection', peer);
    t.after(() => peer.destroy());
    return client;
  }
  async function request(path, method = 'GET', body, token = 'Bearer test') {
    const req = http.request({
      path, method, host: '127.0.0.1',
      ...(server.listening ? { port: server.address().port } : { createConnection }),
      headers: { authorization: token, connection: 'close' },
    });
    req.end(JSON.stringify(body));
    const [res] = await once(req, 'response');
    assert.equal(res.headers.connection, 'close');
    let raw = '';
    for await (const chunk of res) {
      raw += chunk;
      if (path === '/v1/events' && res.statusCode === 200) {
        res.destroy();
        return raw;
      }
    }
    if (res.headers['content-type'] === 'text/event-stream') {
      return raw.trim().split('\n\n').map(frame => {
        const [event, data] = frame.split('\n');
        const payload = JSON.parse(data.slice(6));
        assert.equal(event, 'event: ' + payload.type);
        return payload;
      });
    }
    return { ...JSON.parse(raw), httpStatus: res.statusCode };
  }
  return { paths, request, send: body => request('/v1/responses', 'POST', body) };
}

test('ordered deltas and a single terminal response', async t => {
  const { send } = await fixture(t);
  const events = await send({ input: 'hello', stream: true });
  assert.deepEqual(events.map(e => e.type), [
    'response.output_text.delta', 'response.output_text.delta', 'response.completed',
  ]);
  const { response } = events[2];
  assert.equal(response.output[0].id, events[0].item_id);
  assert.equal(response.output[0].content[0].text, events[0].delta + events[1].delta);
  assert.equal(response.status, 'completed');
});

test('tool call and result match proxy IDs and replay with full content', async t => {
  const { send, request, paths } = await fixture(t);
  const events = await send({ input: 'tool', stream: true, conversation: 'a' });
  const [call, result] = events;
  assert.equal(call.type, 'response.output_item.added');
  assert.equal(call.item.type, 'function_call');
  assert.deepEqual(JSON.parse(call.item.arguments), { command: 'pwd' });
  assert.equal(result.type, 'response.output_item.done');
  assert.equal(result.item.type, 'function_call_output');
  assert.equal(result.item.call_id, call.item.id);
  assert.equal(result.item.output, paths.cwd);
  const row = await request('/v1/conversations/a/items/2');
  assert.equal(row.tool_call_id, call.item.id);
  assert.equal(row.content, paths.cwd);
});

test('Pi sessions survive restart, chain, paginate, rename and delete', async t => {
  const home = temporary(t);
  const conversation = '../opaque';
  const path = '/v1/conversations/' + encodeURIComponent(conversation);
  const first = await fixture(t, home);
  const { id } = await first.send({ conversation, input: 'hello' });
  await first.request(path, 'PATCH', { title: 'Example' });
  const { send, request, paths } = await fixture(t, home);
  const { data } = await request('/v1/conversations');
  assert.equal(data[0].id, conversation);
  assert.equal(data[0].metadata.title, 'Example');
  assert.equal(data[0].metadata.message_count, 2);
  const next = await send({ previous_response_id: id, input: 'again' });
  assert.equal(next.output[0].content[0].text, '1: again');
  const third = await send({ conversation, input: 'third' });
  assert.equal(third.output[0].content[0].text, '2: third');
  const page = await request(path + '/items?limit=2');
  assert.equal(page.has_more, true);
  assert.equal((await request(path + '/items?before=' + page.first_id)).data.length, 4);
  assert.equal(readdirSync(paths.dir).length, 1);
  assert.equal((await request(path, 'DELETE')).ok, true);
  assert.deepEqual(readdirSync(paths.dir), []);
  assert.equal((await request(path + '/items')).httpStatus, 404);
  assert.equal((await send({ previous_response_id: id, input: 'again' })).httpStatus, 404);
});

test('all routes require bearer auth, including health and events', async t => {
  const { request } = await fixture(t);
  for (const path of ['/health', '/v1/events', '/v1/conversations', '/v1/responses', '/unknown']) {
    const response = await request(path, path === '/v1/responses' ? 'POST' : 'GET', undefined, 'test');
    assert.equal(response.httpStatus, 401);
    assert.equal(response.error.type, 'authentication_error');
  }
  assert.equal((await request('/health')).status, 'ok');
  assert.equal(await request('/v1/events'), 'retry: 1000\n\n');
});

test('invalid requests fail before streaming', async t => {
  const { send } = await fixture(t);
  for (const body of [{ input: null }, { attachments: [{}] }, { conversation: 'a', previous_response_id: 'b' }])
    assert.equal((await send({ input: 'hi', stream: true, ...body })).httpStatus, 400);
});

test('failed stream terminates without leaking provider details', async t => {
  const { send } = await fixture(t);
  const events = await send({ input: 'fail', stream: true });
  assert.deepEqual(events.map(e => e.type), ['response.error', 'response.completed']);
  assert.equal(events[1].response.status, 'failed');
  assert.doesNotMatch(JSON.stringify(events), /private provider/);
});

test('workspace defaults inside home and rejects root, cwd and symlink aliases', t => {
  const home = temporary(t);
  const paths = PI_WORKSPACE => directories({ PARLEY_PI_HOME: home, PI_WORKSPACE });
  assert.equal(paths('').cwd, join(home, 'workspace'));
  assert.equal(paths(join(home, 'project')).cwd, join(home, 'project'));
  const alias = join(home, 'alias');
  symlinkSync('/', alias);
  for (const path of ['/', process.cwd(), alias]) assert.throws(() => paths(path), /Refusing/);
});
