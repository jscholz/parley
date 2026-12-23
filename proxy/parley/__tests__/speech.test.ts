import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { deepgramReadAloud, SynthesisError, type ReadAloud } from '../readAloud.ts';
import { handleParleySpeech, handleTts, parseRange, speechCacheKey, trimSpeechCache } from '../speech.ts';
import { chunkForSpeech, cleanForSpeech, CHUNK_MAX, FIRST_CHUNK_MAX } from '../speechText.ts';

test('Deepgram keeps existing saved clips while other providers get separate keys', () => {
  const { id, defaultVoice: voice } = deepgramReadAloud('');
  const text = 'First sentence.\nSecond sentence.';
  const legacy = createHash('sha256').update(`${voice}\n${text}`).digest('hex');
  assert.equal(speechCacheKey(id, voice, text), legacy);
  assert.notEqual(speechCacheKey('fake', voice, text), legacy);
});

class FakeRes extends EventEmitter {
  status = 0;
  headers: Record<string, string> = {};
  chunks: Buffer[] = [];
  headersSent = false;
  writableEnded = false;
  writeHead(status: number, headers: Record<string, string> = {}) { this.status = status; this.headers = headers; this.headersSent = true; }
  write(b: Buffer) { this.chunks.push(Buffer.from(b)); this.emit('write'); }
  end(b?: Buffer | string) { if (b) this.chunks.push(Buffer.from(b)); this.writableEnded = true; this.emit('finish'); }
  get body() { return Buffer.concat(this.chunks); }
}

const LONG = Array.from({ length: 10 }, (_, i) => `This is sentence number ${i + 1} of a reply that is long enough to need several pieces.`).join(' ');
const upstream: any = { getMessage: async (_c: string, id: string) => (id === 'missing' ? null : { id: 1, role: 'assistant', content: `**Bold start.** ${LONG} 👍` }) };

function fakeProvider(calls: string[], failAt?: number): ReadAloud {
  return {
    id: 'fake', defaultVoice: 'v',
    async synthesize(text) {
      const n = calls.push(text) - 1;
      if (failAt === n) throw new SynthesisError(500, 'nope');
      // Later pieces answer sooner than earlier ones.
      await new Promise((r) => setTimeout(r, Math.max(0, 30 - n * 8)));
      return new Response(`<${text}>`).body!;
    },
  };
}

test('speech text: markdown, links and emoji are not read out; a cron wrapper is dropped', () => {
  assert.equal(cleanForSpeech('**Yes.** Use `E27` 👍\n- [two-pack](https://x.y/z?a=1)\n- see https://e.com/p\n```js\nlet x\n```'),
    'Yes. Use E27 two-pack see (link) [code block]');
  assert.equal(cleanForSpeech('Cronjob Response: Q7 Pulse\n(job_id: abc123)\n------\n\n# Brief\nAll quiet.\n\nTo stop or manage this job, send me a new message.'),
    'Brief All quiet.');
});

test('speech text: a short opening piece, sentence-sized pieces, nothing lost', () => {
  const pieces = chunkForSpeech(cleanForSpeech(LONG));
  assert.ok(pieces.length > 3);
  assert.ok(pieces[0].length <= FIRST_CHUNK_MAX);
  assert.ok(pieces.every((p) => p.length <= CHUNK_MAX && p === p.trim()));
  assert.equal(pieces.join(' '), LONG);
  const oneWord = Array.from({ length: 200 }, () => 'word').join(' ');
  assert.equal(chunkForSpeech(oneWord).join(' '), oneWord);
  assert.deepEqual(chunkForSpeech(cleanForSpeech('👍')), []);
});

test('parseRange', () => {
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), null);
  assert.equal(parseRange('items=0-1', 100), null);
  assert.equal(parseRange(undefined, 100), null);
});

test('speech: one stream in the text\'s order, then served from the cache with ranges', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-'));
  const calls: string[] = [];
  const deps = { readAloud: fakeProvider(calls), upstream, cacheDir };
  const res = new FakeRes();
  await handleParleySpeech({ url: '/api/parley/speech/parley:a/msg_1', method: 'GET', headers: {} }, res, 'parley:a', 'msg_1', deps);
  const prepared = cleanForSpeech(`**Bold start.** ${LONG} 👍`);
  const pieces = chunkForSpeech(prepared);
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'audio/mpeg');
  assert.equal(res.body.toString(), pieces.map((p) => `<${p}>`).join(''));
  assert.equal(calls.length, pieces.length);
  const cached = path.join(cacheDir, `${speechCacheKey('fake', 'v', prepared)}.mp3`);
  assert.equal((await fs.readFile(cached)).toString(), res.body.toString());

  // Second listener (or another device): no synthesis, a seekable file.
  deps.readAloud = { ...deps.readAloud, unavailableReason: 'offline' };
  const again = new FakeRes();
  await handleParleySpeech({ url: '/api/parley/speech/parley:a/msg_1', method: 'GET', headers: { range: 'bytes=1-11' } }, again, 'parley:a', 'msg_1', deps);
  assert.equal(calls.length, pieces.length, 'served from the cache');
  assert.equal(again.status, 206);
  assert.equal(again.headers['content-range'], `bytes 1-11/${res.body.length}`);
  assert.equal(again.body.toString(), res.body.toString().slice(1, 12));
  const head = new FakeRes();
  await handleParleySpeech({ url: '/api/parley/speech/parley:a/msg_1', method: 'HEAD', headers: {} }, head, 'parley:a', 'msg_1', deps);
  assert.equal(head.headers['content-length'], String(res.body.length));
  assert.equal(head.body.length, 0);
});

test('speech: a failure part-way ends the stream and caches nothing; a failure at the start is a 502', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-'));
  const mid = new FakeRes();
  await handleParleySpeech({ url: '/x', method: 'GET', headers: {} }, mid, 'parley:a', 'msg_1',
    { readAloud: fakeProvider([], 2), upstream, cacheDir });
  assert.equal(mid.status, 200);
  assert.ok(mid.writableEnded);
  assert.deepEqual(await fs.readdir(cacheDir), []);
  const start = new FakeRes();
  await handleParleySpeech({ url: '/x', method: 'GET', headers: {} }, start, 'parley:a', 'msg_1',
    { readAloud: fakeProvider([], 0), upstream, cacheDir });
  assert.equal(start.status, 502);
});

test('speech: unknown message, bad ids and a bad voice are refused before any synthesis', async () => {
  const calls: string[] = [];
  const deps = { readAloud: fakeProvider(calls), upstream, cacheDir: os.tmpdir() };
  const run = async (chat: string, item: string, url = '/x') => {
    const res = new FakeRes();
    await handleParleySpeech({ url, method: 'GET', headers: {} }, res, chat, item, deps);
    return res.status;
  };
  assert.equal(await run('parley:a', 'missing'), 404);
  assert.equal(await run('../etc', 'msg_1'), 400);
  assert.equal(await run('parley:a', 'msg_1', '/x?voice=a%20b;rm'), 400);
  assert.equal(calls.length, 0);
});

test('speech cache is trimmed oldest first', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-'));
  for (const [name, age] of [['old', 3000], ['mid', 2000], ['new', 1000]] as const) {
    const f = path.join(dir, `${name}.mp3`);
    await fs.writeFile(f, Buffer.alloc(100));
    const at = new Date(Date.now() - age * 1000);
    await fs.utimes(f, at, at);
  }
  await trimSpeechCache(dir, 250);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['mid.mp3', 'new.mp3']);
});

test('speech: without a Deepgram key the route says read-aloud is unavailable (501) and calls nobody', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-'));
  const readAloud = deepgramReadAloud('', async () => assert.fail('unexpected fetch'));
  const res = new FakeRes();
  await handleParleySpeech({ url: '/api/parley/speech/parley:a/msg_1', method: 'GET', headers: {} }, res, 'parley:a', 'msg_1',
    { readAloud, upstream, cacheDir });
  assert.equal(res.status, 501);
  const body = JSON.parse(res.body.toString());
  assert.equal(body.error, 'read_aloud_unavailable');
  assert.match(body.message, /needs a Deepgram key for now/);
  const free = await freeText(readAloud);
  assert.equal(free.status, 501);
  assert.deepEqual(JSON.parse(free.body.toString()), body);
});

test('speech uses structured job output and preserves user quotations', () => {
  assert.equal(cleanForSpeech('different wrapper', { task_name: 'Daily', job_id: 'j', body: 'Hello' }), 'Hello');
  assert.match(cleanForSpeech('Cronjob Response: Daily\n(job_id: j)\n-----\n\nHello', undefined, 'user'), /Cronjob Response/);
});

function postText(readAloud: ReadAloud, res: FakeRes, payload: object) {
  const req = new EventEmitter();
  handleTts(req, res, readAloud);
  req.emit('data', JSON.stringify(payload));
  req.emit('end');
}

async function freeText(readAloud: ReadAloud, payload = { text: ' hello ', model: '' }) {
  const res = new FakeRes();
  const finished = once(res, 'finish');
  postText(readAloud, res, payload);
  await finished;
  return res;
}

test('free text uses one request with the supplied model and preserves provider errors', async () => {
  const calls: string[] = [];
  const provider = fakeProvider(calls);
  const text = '**Read literally** ' + LONG;
  const res = await freeText({
    ...provider,
    async synthesize(input, voice, signal) {
      assert.equal(voice, 'custom');
      return provider.synthesize(input, voice, signal);
    },
  }, { text: ` ${text} `, model: 'custom' });
  assert.deepEqual(calls, [text]);
  assert.equal(res.body.toString(), `<${text}>`);
  const failed = await freeText(fakeProvider([], 0));
  assert.equal(failed.status, 502);
  assert.deepEqual(JSON.parse(failed.body.toString()), { error: 'tts_failed', status: 500, message: 'nope' });
});

for (const route of ['saved', 'free text']) {
  test(`${route} route forwards the first bytes before completion and cancels on disconnect`, async (t) => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-'));
    t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
    const signals: AbortSignal[] = [];
    const readAloud: ReadAloud = {
      id: 'fake', defaultVoice: 'v',
      async synthesize(_text, _voice, signal) {
        signals.push(signal);
        return new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from('first'));
            signal.addEventListener('abort', () => controller.error(signal.reason));
          },
        });
      },
    };
    const res = new FakeRes();
    const first = once(res, 'write');
    const pending = route === 'saved'
      ? handleParleySpeech({ url: '/x', headers: {} }, res, 'a', 'b', { readAloud, upstream, cacheDir })
      : postText(readAloud, res, { text: 'hello' });
    await first;
    assert.equal(res.body.toString(), 'first');
    assert.equal(res.writableEnded, false);
    assert.equal(signals.length, route === 'saved' ? 4 : 1);
    res.emit('close');
    assert.ok(signals.every(signal => signal.aborted));
    await pending;
    assert.deepEqual(await fs.readdir(cacheDir), []);
  });
}

test('saved speech never reuses another provider’s cached bytes', async (t) => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'speech-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  for (const id of ['first', 'second']) {
    const calls: string[] = [];
    const readAloud = { ...fakeProvider(calls), id };
    await handleParleySpeech({ url: '/x', headers: {} }, new FakeRes(), 'a', 'b', { readAloud, upstream, cacheDir });
    assert.ok(calls.length > 0);
  }
  assert.equal((await fs.readdir(cacheDir)).length, 2);
});

test('changing in-call TTS leaves read-aloud on Deepgram with the same default model', async (t) => {
  const old = process.env.PARLEY_AUDIO_TTS_PROVIDER;
  t.after(() => {
    if (old === undefined) delete process.env.PARLEY_AUDIO_TTS_PROVIDER;
    else process.env.PARLEY_AUDIO_TTS_PROVIDER = old;
  });
  for (const selected of ['deepgram_aura', 'elevenlabs']) {
    process.env.PARLEY_AUDIO_TTS_PROVIDER = selected;
    const readAloud = deepgramReadAloud('k', async (url, init) => {
      assert.equal(String(url), 'https://api.deepgram.com/v1/speak?model=aura-2-thalia-en&encoding=mp3');
      assert.equal(init.method, 'POST');
      assert.equal(new Headers(init.headers).get('authorization'), 'Token k');
      assert.equal(init.body, JSON.stringify({ text: 'hello' }));
      assert.ok(init.signal instanceof AbortSignal);
      return new Response('audio');
    });
    assert.equal(readAloud.id, 'deepgram_aura');
    assert.equal((await freeText(readAloud)).body.toString(), 'audio');
  }
});
