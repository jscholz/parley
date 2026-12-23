import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { HTTPAgentUpstream } from '../upstream.ts';
import { __setUpstreamForTest } from '../index.ts';
import {
  initCapture, createCapture, activateCapture, stopCapture, getCapture,
  discardCapture, restoreCapture, handleCaptureDiscard,
} from '../capture.ts';
import { handleParleySessionDelete, handleParleySessionsList } from '../sessions.ts';

const bare = '6fc999bf-7178-4bbc-85d9-3921dfceba05';
const chat = 'parley:' + bare;
let dir: string;
let removed: string[];
let fail: boolean;
let olderUser: boolean;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'parley-delete-'));
  initCapture({ dir });
  removed = [];
  fail = olderUser = false;
  __setUpstreamForTest({
    async deleteConversation(id: string) {
      if (fail) throw Error('unavailable');
      removed.push(id);
    },
    async getMessages(id: string, { before }: { before?: number }) {
      if (fail) throw Error('history unavailable');
      assert.equal(id, chat);
      const role = before ? 'user' : 'assistant';
      return { items: [{ role }], first_id: 5, has_more: olderUser && !before, inflight: [] };
    },
  } as any);
});

afterEach(async () => {
  __setUpstreamForTest(null);
  await rm(dir, { recursive: true, force: true });
});

async function meeting(linkedChat = bare) {
  const { id } = await createCapture({ linkedChat });
  await activateCapture(id);
  await stopCapture(id);
  return id;
}

async function request(action: 'delete' | 'count' | 'discard', id = chat, reason = 'user_discard_document') {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ reason }))]), {
    headers: { 'x-parley-client': 'test-client' },
    url: '/api/parley/sessions?meeting_count_for=' + encodeURIComponent(id),
  });
  let status = 0;
  let body: any;
  const res = {
    writeHead(code: number) { status = code; },
    end(data: string) { body = JSON.parse(data); },
  };
  if (action === 'discard') await handleCaptureDiscard(req as any, res as any, id);
  else if (action === 'count') await handleParleySessionsList(req, res);
  else await handleParleySessionDelete(req, res, id);
  return { status, body };
}

test('chat delete counts and soft-discards both id forms, leaving other sources alone', async () => {
  const a = await meeting();
  const b = await meeting(chat);
  const other = await meeting('other:' + bare);
  assert.equal((await request('count')).body.meeting_count, 2);
  assert.equal((await request('delete')).status, 200);
  assert.deepEqual(removed, [chat]);
  for (const id of [a, b]) assert.equal((await getCapture(id)).status, 'discarded');
  assert.equal((await getCapture(other)).status, 'complete');
  assert.equal((await request('count')).body.meeting_count, 0);
  assert.match(await readFile(join(dir, 'audit.log'), 'utf8'), /chat deleted/);
  assert.equal((await restoreCapture(a)).linked_chat, bare);
});

test('active recording blocks the entire delete before any discard', async () => {
  const a = await meeting();
  const b = await createCapture({ linkedChat: chat });
  await activateCapture(b.id);
  const result = await request('delete');
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'meeting_recording');
  assert.deepEqual(removed, []);
  assert.equal((await getCapture(a)).status, 'complete');
  assert.equal((await getCapture(b.id)).status, 'recording');
});

test('meeting deletion removes an otherwise empty chat and audits the caller', async () => {
  const id = await meeting();
  assert.equal((await request('discard', id)).status, 200);
  assert.equal((await getCapture(id)).status, 'discarded');
  assert.deepEqual(removed, [chat]);
  const audit = await readFile(join(dir, 'audit.log'), 'utf8');
  assert.match(audit, /empty chat removed with its meeting/);
  assert.match(audit, /test-client/);
});

test('a user message on an older page protects the chat', async () => {
  olderUser = true;
  await request('discard', await meeting());
  assert.deepEqual(removed, []);
});

test('another non-discarded capture protects the chat', async () => {
  const a = await meeting();
  await meeting(chat);
  await request('discard', a);
  assert.deepEqual(removed, []);
});

test('recorder cancel does not remove the chat', async () => {
  await request('discard', await meeting(), 'user_discard_pill');
  assert.deepEqual(removed, []);
});

test('upstream failure rolls back only newly discarded captures', async () => {
  const old = await meeting();
  await discardCapture(old);
  const a = await meeting();
  const b = await meeting(chat);
  fail = true;
  assert.equal((await request('delete')).status, 500);
  assert.equal((await getCapture(old)).status, 'discarded');
  for (const id of [a, b]) assert.equal((await getCapture(id)).status, 'complete');
  assert.deepEqual(removed, []);
});

test('unavailable history leaves the chat intact after meeting discard', async () => {
  fail = true;
  const id = await meeting();
  assert.equal((await request('discard', id)).status, 200);
  assert.equal((await getCapture(id)).status, 'discarded');
  assert.deepEqual(removed, []);
});

test('an upstream turn conflict restores captures and reaches the client as 409', async t => {
  const id = await meeting();
  const error = 'The agent is still working in this chat. Try again later.';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error }, { status: 409 }));
  __setUpstreamForTest(new HTTPAgentUpstream({ url: 'http://agent.invalid' }));
  assert.deepEqual(await request('delete'), { status: 409, body: { error } });
  assert.equal((await getCapture(id)).status, 'complete');
});
