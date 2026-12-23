import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { HTTPAgentUpstream } from '../upstream.ts';

const upstream = new HTTPAgentUpstream({ url: 'https://upstream.invalid' });
const encoder = new TextEncoder();

function mockStream(t: TestContext, wire: string, split = false) {
  const bytes = encoder.encode(wire);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (split) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      } else controller.enqueue(bytes);
      controller.close();
    },
  });
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  return body;
}

async function collect<T>(stream: AsyncIterable<T>) {
  const items: T[] = [];
  for await (const item of stream) items.push(item);
  return items;
}

for (const channel of ['responses', 'events']) {
  const response = channel === 'responses';
  const header = response ? 'event: response.output_text.delta\n' : 'id: 7\n';
  const end = response ? 'event: response.completed\ndata: {}\n\n' : '';
  const payload = '{"type":"typing","delta":"🌊"}';
  const read = (signal?: AbortSignal) => response
    ? collect(upstream.sendMessage('c', 'test', { signal }))
    : collect(upstream.subscribeEvents({ signal }));

  for (const scenario of ['LF', 'split CRLF', 'heartbeat', 'split UTF-8', 'multiline JSON']) {
    test(`${channel} decode ${scenario}`, async t => {
      const prefix = scenario === 'heartbeat' ? ': ping\n\n' : '';
      const data = scenario === 'multiline JSON' ? payload.replace(',', ',\ndata: ') : payload;
      const wire = prefix + header + 'data: ' + data + '\n\n' + end;
      const body = mockStream(t, scenario === 'split CRLF' ? wire.replaceAll('\n', '\r\n') : wire,
        scenario.startsWith('split'));
      assert.deepEqual(await read(), response ? [
        { type: 'reply_delta', chat_id: 'c', message_id: 'msg_c', text: '🌊' },
        { type: 'reply_final', chat_id: 'c', message_id: 'msg_c' },
      ] : [{ id: 7, envelope: JSON.parse(payload) }]);
      assert.equal(body.locked, false);
    });
  }

  test(`${channel} keep a newline between data fields so separate numbers cannot merge`, async t => {
    mockStream(t, header + 'data: {"type":"typing","delta":"bad","n":1\ndata: 2}\n\n' + end);
    assert.deepEqual(await read(), response
      ? [{ type: 'reply_final', chat_id: 'c', message_id: 'msg_c' }] : []);
  });

  test(`${channel} release the reader on abort`, async t => {
    const abort = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        abort.signal.addEventListener('abort', () => controller.error(abort.signal.reason));
      },
      pull() { if (body.locked) abort.abort(); },
    });
    t.mock.method(globalThis, 'fetch', async () => new Response(body));
    await assert.rejects(read(abort.signal), { name: 'AbortError' });
    assert.equal(body.locked, false);
  });
}

test('responses report EOF without a terminal event against the initiating send', async t => {
  mockStream(t, 'event: response.in_progress\ndata: {}\n\n');
  const items = await collect(upstream.sendMessage('c', 'test', { userMessageId: 'u' }));
  assert.deepEqual(items.at(-1), {
    type: 'error', chat_id: 'c', user_message_id: 'u',
    message: 'upstream response stream ended before response.completed or response.error',
  });
});

test('events resume with Last-Event-ID and require a numeric ID per frame', async t => {
  const data = 'data: {"type":"typing"}\n\n';
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get('last-event-id'), '0');
    return new Response('id: invalid\n' + data + 'id: 8\n' + data + data);
  });
  assert.deepEqual(await collect(upstream.subscribeEvents({ lastEventId: 0 })),
    [{ id: 8, envelope: { type: 'typing' } }]);
});
