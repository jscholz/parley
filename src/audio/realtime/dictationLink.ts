/**
 * @fileoverview One dictation take, possibly many sockets — the web port of
 * the iPhone's `DictationLink` (mobile/ios/ParleyNative/LiveDictation.swift),
 * speaking the same protocol to `audio-bridge/dictation_socket.py` through
 * the proxy's `/api/rtc/dictation` (admission POST, then the WebSocket).
 *
 *   start → ack(hello)      the bridge's high-water mark for this take
 *   binary frames           [u32 BE seq][640 B PCM16] in order, from the
 *                           buffer's first unacknowledged frame
 *   ack(seq) every 10       the bridge retained everything up to seq
 *   transcript              live words, when the link allows
 *   finish → ack, dictation-final   the transcript of the COMPLETE take
 *
 * The capture never waits for this object: it writes into the buffer from
 * the first sample; this link drains the buffer when and as fast as the
 * network allows. A late or dropped socket loses nothing — a new socket
 * resumes from the last acknowledged frame (the newest socket wins on the
 * bridge). After a failed reconnect the whole take is offered (resume 1): a
 * surviving bridge answers with its high-water mark, a fresh one with 0, in
 * which case the take is replayed and the live words of the old take are
 * muted (the final transcript replaces them).
 *
 * The transport is injected (`open`), so the state machine is unit-tested
 * against a fake socket (dictationLink.test.ts).
 */
import { DictationBuffer } from '../shared/dictationBuffer.ts';
import { dictationType, encodeVoice, receiveDictation, voiceMessage } from './voiceProtocol.ts';
import type { TimedWord } from '../shared/stt-provider.ts';

/** What the link needs from a socket. */
export interface LinkSocket {
  send(data: string | ArrayBuffer): void;
  /** Next text message; rejects once the socket is closed. */
  receive(): Promise<string>;
  close(code?: number): void;
  readonly bufferedAmount: number;
}
export type OpenSocket = (signal: AbortSignal) => Promise<LinkSocket>;

/** connecting: no socket yet (recording regardless) · live: draining in step ·
 *  catching-up: connected, a backlog to drain · offline: down ≥ offlineAfterMs ·
 *  ended: finished, cancelled or given up. */
export type LinkState = 'connecting' | 'live' | 'catching-up' | 'offline' | 'ended';

export const LINK_TIMING = {
  tickMs: 250,
  /** Down this long → "offline" (the phone's 3 s). */
  offlineAfterMs: 3000,
  /** Connected but no ack for this long (and not finishing) → reconnect. */
  stallMs: 3000,
  /** Reconnect delays (the phone's MeetingRetry, capped at 2 s: an admission
   *  POST is cheap, and a link that comes back should be used at once). */
  backoffMs: [500, 1000, 2000],
  /** A backlog over this many frames (1 s) reads as catching up. */
  catchUpFrames: 50,
  /** In step: at most this much unacknowledged (one ack interval + slack). */
  caughtUpFrames: 15,
  /** Finishing: down this long → give up, the recording goes to the batch route. */
  finishDownMs: 3000,
  /** Finishing never takes longer than this, however steadily it drains. */
  finishCapMs: 60_000,
  /** Keep at most this much queued in the socket (backpressure). */
  sendWindowBytes: 64 * 1024,
  /** Flow control: at most this many frames (5 s) sent but not acknowledged.
   *  The bridge queues ≤ 500 frames for its speech service and abandons the
   *  live stream if that queue stays full; a backlog drained at wire speed
   *  after a long gap could fill it. */
  maxInFlightFrames: 250,
  pollMs: 15,
};
export type LinkTiming = typeof LINK_TIMING;

/** Why finish() gave nothing back (the caller then uses the batch route). */
export type FinishMiss = 'never-connected' | 'offline' | 'take-limit' | 'down' | 'stalled' | 'cap' | 'error' | 'cancelled';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function newTakeId(): string {
  const c = (globalThis as any).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `take-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

class Invalid extends Error {}

export class DictationLink {
  readonly buffer: DictationBuffer;
  readonly take: string;
  private readonly open: OpenSocket;
  private readonly chat: string;
  private readonly terms: () => Promise<string[]> | string[];
  private readonly t: LinkTiming;
  private readonly now: () => number;

  private socket: LinkSocket | null = null;
  private abort = new AbortController();
  private monitor: ReturnType<typeof setInterval> | null = null;
  private downSince: number | null;
  private progress: number;
  private connectedOnce = false;
  private finishing = false;
  private twoPass = true;
  private completed = false;
  private stopped = false;
  private takeLimit = false;
  private muted = false;
  /** A frame has gone out on some socket (so a bridge may have spoken words). */
  private sentAny = false;
  /** finish went out on the current socket and its ack has not come back. */
  private awaitFinishAck = false;
  private ended: Promise<void>;
  private endNow!: () => void;
  private lastState: LinkState | null = null;
  /** The bridge's final transcript (null: none, or an error reply). */
  result: string | null = null;
  /** Its word times on the take's clock, when the bridge sent them. */
  resultWords: readonly TimedWord[] | null = null;
  finalError: string | null = null;
  /** Sockets that completed the hello (diagnostics and tests). */
  connects = 0;

  onWords: ((text: string, final: boolean, words?: readonly TimedWord[]) => void) | null = null;
  /** A fresh bridge is replaying the take from its first frame, so its live
   *  words start over. Return true when the live words so far were taken
   *  out (they will be rebuilt by the replay, as the iPhone does); false
   *  mutes live words for the rest of the take (the final covers it all). */
  onRestart: (() => boolean) | null = null;
  onState: ((state: LinkState) => void) | null = null;

  constructor(opts: {
    buffer: DictationBuffer;
    open: OpenSocket;
    chat: string;
    terms?: () => Promise<string[]> | string[];
    take?: string;
    timing?: Partial<LinkTiming>;
    now?: () => number;
  }) {
    this.buffer = opts.buffer;
    this.open = opts.open;
    this.chat = opts.chat;
    this.terms = opts.terms ?? (() => []);
    this.take = opts.take ?? newTakeId();
    this.t = { ...LINK_TIMING, ...opts.timing };
    this.now = opts.now ?? (() => Date.now());
    this.downSince = this.now();
    this.progress = this.now();
    this.ended = new Promise<void>((r) => { this.endNow = r; });
  }

  /** Ever completed a hello with the bridge. */
  get connected(): boolean { return this.connectedOnce; }
  /** Live words were muted after a bridge restart (the host could not clear them). */
  get restarted(): boolean { return this.muted; }
  /** Connected now and in step: every written frame acknowledged but the
   *  last ack interval. Live words then cover the take as well as they can. */
  get caughtUp(): boolean {
    return this.connectedOnce && this.downSince === null && this.buffer.backlog <= this.t.caughtUpFrames
      && !this.muted && !this.takeLimit && !this.stopped;
  }
  get offline(): boolean {
    return this.downSince !== null && this.now() - this.downSince >= this.t.offlineAfterMs;
  }

  state(): LinkState {
    if (this.stopped || this.completed) return 'ended';
    if (this.downSince !== null) return this.offline ? 'offline' : 'connecting';
    return this.buffer.backlog > this.t.catchUpFrames ? 'catching-up' : 'live';
  }

  start(): void {
    this.monitor = setInterval(() => this.tick(), this.t.tickMs);
    void this.run();
  }

  private emitState(): void {
    const s = this.state();
    if (s === this.lastState) return;
    this.lastState = s;
    try { this.onState?.(s); } catch { /* listener */ }
  }

  private tick(): void {
    if (this.stopped || this.completed) return;
    const now = this.now();
    // Owed: audio the bridge has not acknowledged, or the ack of a finish.
    // Once that ack is in, the bridge is transcribing: silence is expected.
    const owed = this.buffer.backlog > 0 || this.awaitFinishAck;
    if (this.downSince !== null) {
      if (now - this.progress >= 12_000) this.socket?.close(4000);
    } else if (!owed) {
      // Nothing owed (the microphone is still opening): not a stall.
      if (!this.finishing) this.progress = now;
    } else if (now - this.progress >= this.t.stallMs) {
      // Connected, yet nothing acknowledged — also while finishing: a dead
      // path. Drop it; the retry loop opens a new socket that resumes from
      // the last ack (and sends finish again).
      this.markDown();
      this.socket?.close(4000);
    }
    this.emitState();
  }

  private markDown(): void {
    if (this.downSince === null) this.downSince = this.now();
  }

  private async run(): Promise<void> {
    let attempt = 0;
    let probe = false;
    while (!this.stopped && !this.completed) {
      let ws: LinkSocket | null = null;
      try {
        ws = await this.open(this.abort.signal);
        if (this.stopped || this.completed) { ws.close(1000); return; }
        this.socket = ws;
        this.awaitFinishAck = false;
        this.progress = this.now();
        const from = probe ? 1 : this.buffer.resumeFrom;
        const terms = await this.terms();
        // words: the web asks for word times (dictate.ts places by them).
        ws.send(JSON.stringify(encodeVoice(voiceMessage.dictationStart(this.chat, this.take, terms, from, true), 'socket')));
        const hello = await this.receive(ws);
        const seq = hello?.type === dictationType.ack ? hello.seq : -1;
        if (seq < from - 1 || seq > this.buffer.last) throw new Invalid('hello');
        if (this.connectedOnce && seq === 0 && this.sentAny) {
          // The bridge has no audio of this take (a fresh bridge, or one that
          // discarded the take after a protocol error): replay all of it.
          // Its words start over from the first frame, so the live words so
          // far must go (or, if they cannot, live words pause until the final).
          this.buffer.restart();
          if (!this.muted) {
            let cleared = false;
            try { cleared = this.onRestart?.() === true; } catch { /* listener */ }
            if (!cleared) this.muted = true;
          }
        }
        probe = false;
        this.buffer.acknowledge(seq);
        this.connectedOnce = true;
        this.connects++;
        this.downSince = null;
        this.progress = this.now();
        attempt = 0;
        this.emitState();
        await this.stream(ws);
      } catch {
        if (ws) ws.close(4000);
        if (this.socket === ws) this.socket = null;
        if (this.stopped || this.completed) return;
        probe = this.connectedOnce && this.downSince !== null;
        this.markDown();
        this.emitState();
        const delays = this.t.backoffMs;
        await sleep(delays[Math.min(attempt++, delays.length - 1)]);
      }
    }
  }

  private async receive(ws: LinkSocket) {
    const event = receiveDictation(await ws.receive());
    if (event?.type === dictationType.error) {
      if (event.code === 'take_limit') {
        this.takeLimit = true;
        this.stopped = true;
        this.endNow();
      }
      throw new Invalid(event.code || 'error');
    }
    return event;
  }

  private async stream(ws: LinkSocket): Promise<void> {
    let alive = true;
    const sender = (async () => {
      let next = this.buffer.resumeFrom;
      try {
        while (alive && this.socket === ws) {
          const packet = this.buffer.packet(next);
          if (packet) {
            if (ws.bufferedAmount > this.t.sendWindowBytes
              || next - this.buffer.acknowledged > this.t.maxInFlightFrames) { await sleep(this.t.pollMs); continue; }
            ws.send(packet);
            this.sentAny = true;
            next++;
          } else if (this.finishing) {
            ws.send(JSON.stringify(encodeVoice(voiceMessage.dictationFinish(this.twoPass), 'socket')));
            this.awaitFinishAck = true;
            this.progress = this.now();
            return;
          } else {
            await sleep(this.t.pollMs);
          }
        }
      } catch {
        ws.close(4000);
      }
    })();
    try {
      for (;;) {
        const event = await this.receive(ws);
        if (this.socket !== ws) throw new Invalid('replaced');
        if (!event) continue;
        if (event.type === dictationType.ack) {
          if (event.seq > this.buffer.last) throw new Invalid('ack');
          const before = this.buffer.acknowledged;
          this.buffer.acknowledge(event.seq);
          if (this.buffer.acknowledged > before || this.buffer.backlog === 0 || this.awaitFinishAck) this.progress = this.now();
          this.awaitFinishAck = false;
          this.emitState();
        } else if (event.type === dictationType.words) {
          if (event.role === 'user' && !this.muted) {
            try { this.onWords?.(event.text, event.is_final, event.words); } catch { /* listener */ }
          }
        } else if (event.type === dictationType.final) {
          if (!this.finishing || this.buffer.backlog !== 0) throw new Invalid('early final');
          this.result = event.error == null && typeof event.text === 'string' ? event.text.trim() : null;
          this.resultWords = this.result !== null ? event.words ?? null : null;
          this.finalError = event.error ?? null;
          this.completed = true;
          this.endNow();
          this.emitState();
          return;
        }
      }
    } finally {
      alive = false;
      await sender;
    }
  }

  /**
   * Finish the take: the buffer drains, the bridge transcribes the complete
   * audio (`twoPass`: one pass over all of it; otherwise its live finals).
   * Resolves the text, or null when the socket cannot deliver — `miss` then
   * says why and the caller hands the recording to the batch route:
   *   never connected / offline now → at once;
   *   down for finishDownMs while finishing; no acknowledged progress for
   *   `timeoutMs`; finishCapMs in all.
   */
  async finish(timeoutMs: number, twoPass: boolean): Promise<{ text: string | null; miss: FinishMiss | null }> {
    try {
      if (this.takeLimit) return { text: null, miss: 'take-limit' };
      if (!this.connectedOnce) return { text: null, miss: 'never-connected' };
      if (this.offline) return { text: null, miss: 'offline' };
      this.finishing = true;
      this.twoPass = twoPass;
      const t0 = this.now();
      this.progress = Math.max(this.progress, t0);
      for (;;) {
        if (this.completed) return this.result !== null ? { text: this.result, miss: null } : { text: null, miss: 'error' };
        if (this.stopped) return { text: null, miss: this.takeLimit ? 'take-limit' : 'cancelled' };
        const now = this.now();
        if (this.downSince !== null && now - this.downSince >= this.t.finishDownMs) return { text: null, miss: 'down' };
        if (now - this.progress >= timeoutMs) return { text: null, miss: 'stalled' };
        if (now - t0 >= this.t.finishCapMs) return { text: null, miss: 'cap' };
        await Promise.race([sleep(20), this.ended]);
      }
    } finally {
      this.cancel();
    }
  }

  /** End the take: the bridge discards it (normal closure). Idempotent. */
  cancel(): void {
    if (this.stopped && !this.monitor && !this.socket) return;
    this.stopped = true;
    if (this.monitor) { clearInterval(this.monitor); this.monitor = null; }
    this.abort.abort();
    this.onWords = null;
    this.onRestart = null;
    const ws = this.socket;
    this.socket = null;
    ws?.close(1000);
    this.endNow();
    this.emitState();
    this.onState = null;
  }
}

// ── The browser transport ────────────────────────────────────────────────

/** A WebSocket as a LinkSocket: messages queue until received. */
export class SocketChannel implements LinkSocket {
  private queue: string[] = [];
  private waiters: Array<{ resolve: (s: string) => void; reject: (e: Error) => void }> = [];
  private closed: Error | null = null;
  private ws: WebSocket;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') { this.fail(new Error('binary from bridge')); return; }
      const w = this.waiters.shift();
      if (w) w.resolve(e.data); else this.queue.push(e.data);
    };
    ws.onclose = () => this.fail(new Error('closed'));
    ws.onerror = () => this.fail(new Error('socket error'));
  }

  private fail(e: Error): void {
    if (!this.closed) this.closed = e;
    for (const w of this.waiters.splice(0)) w.reject(this.closed);
    try { this.ws.close(4000); } catch { /* closing */ }
  }

  receive(): Promise<string> {
    const next = this.queue.shift();
    if (next !== undefined) return Promise.resolve(next);
    if (this.closed) return Promise.reject(this.closed);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  send(data: string | ArrayBuffer): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) throw this.closed ?? new Error('not open');
    this.ws.send(data);
  }

  get bufferedAmount(): number { return this.ws.bufferedAmount; }

  close(code = 1000): void {
    try { this.ws.close(code); } catch { /* already closed */ }
    this.fail(new Error('closed'));
  }
}

export const DICTATION_PATH = '/api/rtc/dictation';

/** Admission (the proxy sets a one-use cookie bound to this path), then the
 *  upgrade, which carries that cookie. Bounded: 8 s for the POST, 10 s for
 *  the socket to open, as on the phone. */
export async function openBrowserSocket(signal: AbortSignal): Promise<LinkSocket> {
  const admit = new AbortController();
  const stop = () => admit.abort();
  signal.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, 8000);
  try {
    const res = await fetch(DICTATION_PATH, { method: 'POST', credentials: 'same-origin', signal: admit.signal });
    if (res.status !== 204) throw Error(`admission ${res.status}`);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
  signal.throwIfAborted();
  const url = new URL(DICTATION_PATH, location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(url.href);
  const channel = new SocketChannel(ws);
  await new Promise<void>((resolve, reject) => {
    const done = (err?: Error) => {
      clearTimeout(t);
      signal.removeEventListener('abort', onAbort);
      ws.removeEventListener('open', onOpen);
      ws.removeEventListener('close', onClose);
      if (err) { channel.close(4000); reject(err); } else resolve();
    };
    const onOpen = () => done();
    const onClose = () => done(Error('socket closed while opening'));
    const onAbort = () => done(Error('aborted'));
    const t = setTimeout(() => done(Error('socket open timeout')), 10_000);
    ws.addEventListener('open', onOpen);
    ws.addEventListener('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return channel;
}
