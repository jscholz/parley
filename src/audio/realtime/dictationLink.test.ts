// The link's state machine against a fake socket and a fake bridge that keeps
// the rules of audio-bridge/dictation_socket.py: a take outlives its socket,
// frames must arrive contiguously (1 ≤ seq ≤ high-water + 1, duplicates
// ignored), ack every 10, the newest socket for a take wins, finish → ack +
// dictation-final of everything received.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DictationBuffer } from '../shared/dictationBuffer.ts';
import { FRAME_BYTES } from '../shared/dictationPcm.ts';
import { DictationLink, type LinkSocket } from './dictationLink.ts';

const timing = {
  tickMs: 10, offlineAfterMs: 120, stallMs: 150, backoffMs: [10, 20, 40],
  catchUpFrames: 5, finishDownMs: 150, finishCapMs: 5000, pollMs: 2,
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, ms = 3000, what = 'condition') {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw Error(`timed out: ${what}`);
    await sleep(5);
  }
}
const pcm = (n: number) => new Uint8Array(FRAME_BYTES).fill(n & 0xff);

class FakeSocket implements LinkSocket {
  inbox: string[] = [];
  waiters: Array<[(s: string) => void, (e: Error) => void]> = [];
  closed = false;
  closeCode: number | undefined;
  bufferedAmount = 0;
  bridge: FakeBridge;
  constructor(bridge: FakeBridge) { this.bridge = bridge; }
  send(data: string | ArrayBuffer) {
    if (this.closed) throw Error('closed');
    const copy = typeof data === 'string' ? data : data.slice(0);
    setTimeout(() => this.bridge.receive(this, copy), this.bridge.latencyMs);
  }
  receive(): Promise<string> {
    const m = this.inbox.shift();
    if (m !== undefined) return Promise.resolve(m);
    if (this.closed) return Promise.reject(Error('closed'));
    return new Promise((res, rej) => this.waiters.push([res, rej]));
  }
  deliver(msg: object) {
    if (this.closed) return;
    const s = JSON.stringify(msg);
    const w = this.waiters.shift();
    if (w) w[0](s); else this.inbox.push(s);
  }
  close(code?: number) {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    for (const [, rej] of this.waiters.splice(0)) rej(Error('closed'));
    this.bridge.disconnected(this, code);
  }
}

type Take = { seq: number; frames: number[]; socket: FakeSocket | null; finishing: boolean; chat: string };

class FakeBridge {
  takes = new Map<string, Take>();
  owner = new Map<FakeSocket, string>();
  sockets: FakeSocket[] = [];
  refuse = false;
  silent = false;           // accepts frames but never acks (a dead path)
  latencyMs = 0;
  wordsEvery = 5;
  starts: Array<{ resume: number; take: string }> = [];
  protocolErrors = 0;
  finalText: ((frames: number[]) => string) | null = null;
  finalWords: unknown[] | null = null;
  startMessages: Array<Record<string, unknown>> = [];
  finalError: string | null = null;
  ackTwice = false;
  noFinal = false;

  open = async (_signal: AbortSignal): Promise<LinkSocket> => {
    await sleep(1);
    if (this.refuse) throw Error('admission refused');
    const s = new FakeSocket(this);
    this.sockets.push(s);
    return s;
  };

  receive(ws: FakeSocket, data: string | ArrayBuffer) {
    if (ws.closed) return;
    const key = this.owner.get(ws);
    if (typeof data === 'string') {
      const msg = JSON.parse(data);
      if (!key) {
        assert.equal(msg.type, 'start');
        assert.equal(msg.sample_rate, 16000);
        this.startMessages.push(msg);
        this.starts.push({ resume: msg.resume_from, take: msg.take_id });
        let take = this.takes.get(msg.take_id);
        if (!take) {
          if (msg.resume_from !== 1) return this.reject(ws);
          take = { seq: 0, frames: [], socket: null, finishing: false, chat: msg.chat_id };
          this.takes.set(msg.take_id, take);
        }
        if (msg.resume_from > take.seq + 1) return this.reject(ws);
        // Newest socket wins: the old one is closed.
        if (take.socket && take.socket !== ws) take.socket.close(1011);
        take.socket = ws;
        this.owner.set(ws, msg.take_id);
        ws.deliver({ type: 'ack', seq: take.seq });
        return;
      }
      const take = this.takes.get(key)!;
      if (msg.type !== 'finish') return this.reject(ws);
      take.finishing = true;
      ws.deliver({ type: 'ack', seq: take.seq });
      setTimeout(() => {
        if (ws.closed || this.noFinal) return;
        if (this.finalError) ws.deliver({ type: 'dictation-final', id: key, error: this.finalError });
        else ws.deliver({ type: 'dictation-final', id: key, text: this.finalText ? this.finalText(take.frames) : take.frames.map((n) => `f${n}`).join(' '), ...(this.finalWords && { words: this.finalWords }) });
      }, 5);
      return;
    }
    if (!key) return this.reject(ws);
    const take = this.takes.get(key)!;
    const bytes = new Uint8Array(data);
    if (bytes.byteLength !== 4 + FRAME_BYTES || take.finishing) return this.reject(ws);
    const seq = new DataView(data).getUint32(0, false);
    if (seq < 1 || seq > take.seq + 1) return this.reject(ws);
    if (seq > take.seq) {
      take.seq = seq;
      take.frames.push(seq);
      this.history.set(key, take.frames);
      if (seq % this.wordsEvery === 0) ws.deliver({ type: 'transcript', role: 'user', text: `w${seq / this.wordsEvery}`, is_final: true });
    }
    if (seq % 10 === 0 && !this.silent) {
      ws.deliver({ type: 'ack', seq: take.seq });
      if (this.ackTwice) ws.deliver({ type: 'ack', seq: take.seq });
    }
  }

  reject(ws: FakeSocket) {
    this.protocolErrors++;
    ws.deliver({ type: 'error', code: 'protocol' });
    // As dictation_socket.py: a rejected socket is terminal — the take goes.
    const key = this.owner.get(ws);
    if (key) this.takes.delete(key);
    ws.close(1002);
  }

  disconnected(ws: FakeSocket, code?: number) {
    const key = this.owner.get(ws);
    const take = key ? this.takes.get(key) : null;
    if (take && take.socket === ws) {
      take.socket = null;
      if (code === 1000 && key) this.takes.delete(key);
    }
  }

  /** The network drops every open socket. */
  drop() { for (const s of this.sockets) if (!s.closed) s.close(1006); }
  /** The bridge restarts: it forgets every take. */
  forget() { this.drop(); this.takes.clear(); }
  take(): Take { return [...this.takes.values()][0]; }
  /** Every frame each take ever accepted, kept after the take is gone. */
  history = new Map<string, number[]>();
  /** Largest number of frames sent and not yet acknowledged, per take. */
  maxInFlight = 0;
}

function setup(bridge: FakeBridge) {
  const buffer = new DictationBuffer();
  const link = new DictationLink({ buffer, open: bridge.open, chat: 'c', timing });
  const words: string[] = [];
  link.onWords = (t) => words.push(t);
  let writing = true;
  let n = 0;
  // The capture: a frame every 2 ms (fast-forward audio), regardless of the link.
  const writer = (async () => { while (writing) { buffer.append(pcm(++n)); await sleep(2); } })();
  const stopWriting = async () => { writing = false; await writer; };
  return { buffer, link, words, stopWriting };
}
const accepted = (bridge: FakeBridge) => [...bridge.history.values()].at(-1) ?? [];
const contiguous = (frames: number[], last: number) =>
  frames.length === last && frames.every((s, i) => s === i + 1);

test('link: normal — drains in order, acks advance, finish returns the complete take', async () => {
  const bridge = new FakeBridge();
  const { buffer, link, words, stopWriting } = setup(bridge);
  link.start();
  await until(() => buffer.acknowledged >= 40, 3000, 'acks');
  assert.equal(link.state() === 'live' || link.state() === 'catching-up', true);
  await stopWriting();
  const { text, miss } = await link.finish(2000, true);
  assert.equal(miss, null);
  assert.ok(contiguous(accepted(bridge), buffer.last), 'the bridge accepted every frame once, in order');
  assert.equal(text, Array.from({ length: buffer.last }, (_, i) => `f${i + 1}`).join(' '));
  assert.equal(buffer.backlog, 0);
  assert.ok(words.length >= 8, 'live words arrived');
  assert.equal(bridge.protocolErrors, 0);
  assert.equal(link.state(), 'ended');
});

test('link: connects late — the backlog recorded meanwhile is delivered in full, in order', async () => {
  const bridge = new FakeBridge();
  bridge.refuse = true;
  const { buffer, link, stopWriting } = setup(bridge);
  link.start();
  await sleep(200);
  assert.equal(link.connected, false);
  assert.equal(link.state(), 'offline');
  const recorded = buffer.last;
  assert.ok(recorded > 40, `recorded ${recorded} frames while the link was down`);
  bridge.refuse = false;
  await until(() => link.connected, 3000, 'late connect');
  await until(() => buffer.acknowledged > recorded, 3000, 'backlog drained');
  await stopWriting();
  const { text, miss } = await link.finish(2000, true);
  assert.equal(miss, null);
  assert.ok(contiguous(accepted(bridge), buffer.last), 'the bridge accepted every frame once, in order');
  assert.equal(text!.split(' ').length, buffer.last);
  assert.equal(bridge.protocolErrors, 0);
  assert.equal(bridge.starts[0].resume, 1);
});

test('link: dropped mid-drain — a new socket resumes from the last ack; nothing missing, no duplicate words', async () => {
  const bridge = new FakeBridge();
  bridge.latencyMs = 3;
  const { buffer, link, words, stopWriting } = setup(bridge);
  link.start();
  await until(() => buffer.acknowledged >= 30, 3000, 'first acks');
  bridge.drop();
  bridge.refuse = true;
  await sleep(150);
  bridge.refuse = false;
  await until(() => link.connects >= 2 && buffer.backlog < 5, 3000, 'resumed');
  await stopWriting();
  const take = bridge.take();
  const { text, miss } = await link.finish(2000, true);
  assert.equal(miss, null);
  const got = text!.split(' ');
  assert.equal(got.length, buffer.last, 'every frame is in the final');
  assert.equal(new Set(got).size, got.length, 'no frame twice');
  assert.ok(contiguous(take.frames, buffer.last));
  assert.equal(new Set(words).size, words.length, 'no live word twice');
  // The resume asked for the first unacknowledged frame (or probed from 1).
  assert.ok(bridge.starts.length >= 2);
  assert.equal(bridge.protocolErrors, 0);
});

test('link: duplicate and stale acks are harmless; an ack past the last frame is a broken socket, not a crash', async () => {
  const bridge = new FakeBridge();
  bridge.ackTwice = true;
  const { buffer, link, stopWriting } = setup(bridge);
  link.start();
  await until(() => buffer.acknowledged >= 30, 3000, 'acks');
  bridge.sockets.at(-1)!.deliver({ type: 'ack', seq: 3 });                 // stale
  bridge.sockets.at(-1)!.deliver({ type: 'ack', seq: buffer.last + 500 }); // impossible
  await until(() => link.connects >= 2, 3000, 'reconnected after the bad ack');
  await stopWriting();
  const { text, miss } = await link.finish(2000, true);
  assert.equal(miss, null);
  assert.equal(text!.split(' ').length, buffer.last);
});

test('link: a stalled socket is replaced; the bridge closes the old one (newest socket wins)', async () => {
  const bridge = new FakeBridge();
  const { buffer, link, stopWriting } = setup(bridge);
  link.start();
  await until(() => buffer.acknowledged >= 20, 3000, 'acks');
  bridge.silent = true;
  const first = bridge.sockets.at(-1)!;
  await until(() => link.connects >= 2, 3000, 'replacement socket');
  bridge.silent = false;
  assert.equal(first.closed, true);
  await until(() => buffer.backlog < 10, 3000, 'caught up');
  await stopWriting();
  const { text, miss } = await link.finish(2000, true);
  assert.equal(miss, null);
  assert.equal(text!.split(' ').length, buffer.last);
});

test('link: never connects — finish gives up at once; the whole recording is still in the buffer', async () => {
  const bridge = new FakeBridge();
  bridge.refuse = true;
  const { buffer, link, stopWriting } = setup(bridge);
  link.start();
  await sleep(150);
  await stopWriting();
  const t0 = Date.now();
  const { text, miss } = await link.finish(2000, true);
  assert.equal(text, null);
  assert.equal(miss, 'never-connected');
  assert.ok(Date.now() - t0 < 50);
  assert.ok(buffer.last > 30);
  assert.equal(buffer.packet(1) !== null && buffer.packet(buffer.last) !== null, true);
});

test('link: down while finishing — gives up after finishDownMs (the batch route takes over)', async () => {
  const bridge = new FakeBridge();
  const { buffer, link, stopWriting } = setup(bridge);
  link.start();
  await until(() => buffer.acknowledged >= 20, 3000, 'acks');
  await stopWriting();
  bridge.refuse = true;
  bridge.silent = true;
  bridge.drop();
  const t0 = Date.now();
  const { text, miss } = await link.finish(5000, true);
  assert.equal(text, null);
  assert.ok(miss === 'down' || miss === 'offline', String(miss));
  assert.ok(Date.now() - t0 < 1000);
});

test('link: an error final is no transcript', async () => {
  const bridge = new FakeBridge();
  bridge.finalError = 'finish timeout';
  const { buffer, link, stopWriting } = setup(bridge);
  link.start();
  await until(() => buffer.acknowledged >= 10, 3000, 'acks');
  await stopWriting();
  const { text, miss } = await link.finish(2000, true);
  assert.equal(text, null);
  assert.equal(miss, 'error');
  assert.equal(link.finalError, 'finish timeout');
});

test('link: a fresh bridge (take forgotten) replays the whole take; the host clears the live words and they start over', async () => {
  const bridge = new FakeBridge();
  const { buffer, link, words, stopWriting } = setup(bridge);
  let restarted = 0;
  link.onRestart = () => { restarted++; words.length = 0; return true; };
  link.start();
  await until(() => buffer.acknowledged >= 30, 3000, 'acks');
  bridge.forget();
  await until(() => restarted === 1, 3000, 'restart');
  await until(() => words.length >= 8, 3000, 'live words resumed from the replay');
  await stopWriting();
  const { text, miss } = await link.finish(2000, true);
  assert.equal(miss, null);
  assert.equal(text!.split(' ').length, buffer.last);
  assert.deepEqual(words.slice(0, 3), ['w1', 'w2', 'w3'], 'the replay rebuilds the words from the start');
  assert.equal(new Set(words).size, words.length, 'no word twice');
  assert.equal(link.restarted, false);
});

test('link: a fresh bridge, live words the host cannot clear → paused; the final still covers all', async () => {
  const bridge = new FakeBridge();
  const { buffer, link, words, stopWriting } = setup(bridge);
  link.onRestart = () => false;
  link.start();
  await until(() => buffer.acknowledged >= 30, 3000, 'acks');
  bridge.forget();
  await until(() => link.restarted, 3000, 'restart');
  const at = words.length;
  await until(() => buffer.acknowledged >= 40, 3000, 'replayed');
  await stopWriting();
  const { text } = await link.finish(2000, true);
  assert.equal(text!.split(' ').length, buffer.last);
  assert.equal(words.length, at);
  assert.equal(link.caughtUp, false);
});

test('link: a protocol error discards the take on the bridge (as dictation_socket.py); live words still resume', async () => {
  const bridge = new FakeBridge();
  const { buffer, link, words, stopWriting } = setup(bridge);
  link.onRestart = () => { words.length = 0; return true; };
  link.start();
  await until(() => buffer.acknowledged >= 30, 3000, 'acks');
  bridge.reject(bridge.sockets.at(-1)!);
  await until(() => link.connects >= 2, 3000, 'reconnected');
  await until(() => words.length >= 8, 3000, 'live words resumed');
  await stopWriting();
  const { text, miss } = await link.finish(2000, true);
  assert.equal(miss, null);
  assert.equal(text!.split(' ').length, buffer.last);
});

test('link: flow control — a long backlog drains at most maxInFlightFrames ahead of the acks', async () => {
  const bridge = new FakeBridge();
  bridge.refuse = true;
  bridge.latencyMs = 10;
  const buffer = new DictationBuffer();
  for (let i = 1; i <= 600; i++) buffer.append(pcm(i));
  const link = new DictationLink({ buffer, open: bridge.open, chat: 'c', timing: { ...timing, maxInFlightFrames: 50 } });
  const sent: number[] = [];
  const open = bridge.open;
  link['open' as never] = (async (signal: AbortSignal) => {
    const ws = await open(signal);
    const send = ws.send.bind(ws);
    ws.send = (d: string | ArrayBuffer) => {
      if (typeof d !== 'string') {
        const seq = new DataView(d).getUint32(0, false);
        sent.push(seq);
        bridge.maxInFlight = Math.max(bridge.maxInFlight, seq - buffer.acknowledged);
      }
      send(d);
    };
    return ws;
  }) as never;
  link.start();
  bridge.refuse = false;
  await until(() => buffer.acknowledged === 600, 5000, 'drained');
  assert.ok(bridge.maxInFlight <= 50, `in flight ${bridge.maxInFlight}`);
  const { text } = await link.finish(2000, true);
  assert.equal(text!.split(' ').length, 600);
});

test('link: a socket that dies silently while finishing is noticed (stall), not waited out', async () => {
  const bridge = new FakeBridge();
  const { buffer, link, stopWriting } = setup(bridge);
  link.start();
  await until(() => buffer.acknowledged >= 20, 3000, 'acks');
  await stopWriting();
  // The path goes dead: nothing is answered, and no new socket can open.
  bridge.silent = true;
  bridge.refuse = true;
  bridge.finalError = null;
  const blackhole = bridge.sockets.at(-1)!;
  blackhole.deliver = () => {};
  const t0 = Date.now();
  const { text, miss } = await link.finish(5000, true);
  assert.equal(text, null);
  assert.equal(miss, 'down');
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms (timeout is 5000)`);
});

test('link: cancel wakes a waiting finish at once', async () => {
  const bridge = new FakeBridge();
  const { buffer, link, stopWriting } = setup(bridge);
  link.start();
  await until(() => buffer.acknowledged >= 10, 3000, 'acks');
  await stopWriting();
  bridge.noFinal = true;
  const done = link.finish(5000, true);
  await sleep(30);
  const t0 = performance.now();
  link.cancel();
  const { miss } = await done;
  assert.equal(miss, 'cancelled');
  assert.ok(performance.now() - t0 < 5, `woke after ${performance.now() - t0} ms`);
});

test('link: take_limit from the bridge ends the link; finish reports it', async () => {
  const bridge = new FakeBridge();
  const { buffer, link, stopWriting } = setup(bridge);
  link.start();
  await until(() => buffer.acknowledged >= 10, 3000, 'acks');
  bridge.sockets.at(-1)!.deliver({ type: 'error', code: 'take_limit' });
  await sleep(30);
  await stopWriting();
  const { text, miss } = await link.finish(2000, true);
  assert.equal(text, null);
  assert.equal(miss, 'take-limit');
});

test('link: cancel closes normally (the bridge discards the take) and stops retrying', async () => {
  const bridge = new FakeBridge();
  const { buffer, link, stopWriting } = setup(bridge);
  link.start();
  await until(() => buffer.acknowledged >= 10, 3000, 'acks');
  const ws = bridge.sockets.at(-1)!;
  link.cancel();
  await stopWriting();
  assert.equal(ws.closeCode, 1000);
  assert.equal(bridge.takes.size, 0);
  const opened = bridge.sockets.length;
  await sleep(100);
  assert.equal(bridge.sockets.length, opened);
  assert.equal(link.state(), 'ended');
});

test('link: asks for word times; live words and the complete-take final carry them (on the take clock)', async () => {
  const bridge = new FakeBridge();
  bridge.wordsEvery = 1e9;
  bridge.finalText = () => 'Hi there.';
  bridge.finalWords = [['Hi', 0.1, 0.3], ['there.', 0.4, 0.8]];
  const { buffer, link, stopWriting } = setup(bridge);
  const got: Array<[string, boolean, unknown]> = [];
  link.onWords = (t, f, w) => got.push([t, f, w]);
  link.start();
  await until(() => buffer.acknowledged >= 10, 3000, 'acks');
  assert.equal(bridge.startMessages[0].words, true, 'the web asks for word times');
  bridge.take().socket!.deliver({ type: 'transcript', role: 'user', text: 'hi', is_final: false, words: [['hi', 0.1, 0.3]] });
  // A malformed words field is dropped (the text still arrives, untimed).
  bridge.take().socket!.deliver({ type: 'transcript', role: 'user', text: 'x', is_final: false, words: [['x', 2, 1]] });
  await until(() => got.length === 2, 3000, 'words');
  assert.deepEqual(got, [['hi', false, [['hi', 0.1, 0.3]]], ['x', false, undefined]]);
  await stopWriting();
  const { text } = await link.finish(2000, true);
  assert.equal(text, 'Hi there.');
  assert.deepEqual(link.resultWords, [['Hi', 0.1, 0.3], ['there.', 0.4, 0.8]]);
});
