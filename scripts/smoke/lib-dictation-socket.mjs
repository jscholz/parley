// A mock of the audio bridge's live-dictation socket for the sandbox (which has
// no bridge): the admission POST /api/rtc/dictation and the WebSocket upgrade
// are intercepted with Playwright (page.route + page.routeWebSocket), so the
// page uses its REAL fetch and WebSocket while this file plays the bridge.
//
// It keeps the rules of audio-bridge/dictation_socket.py, so a client bug
// shows up as a protocol error here rather than passing quietly:
//   - start {chat_id, take_id, keyterms, sample_rate:16000, resume_from} →
//     ack(high-water); a take outlives its socket; an unknown take must start
//     at resume_from 1; resume_from may not pass high-water + 1;
//   - binary frames are [u32 BE seq][640 B PCM16]; 1 ≤ seq ≤ high-water + 1
//     (duplicates ignored); ack every 10;
//   - the newest socket for a take wins (the old one is closed);
//   - finish → ack(high-water) then dictation-final for the whole take;
//   - close 1000 discards the take, anything else keeps it; a protocol
//     error is terminal and discards the take too (so the client's next
//     socket meets a bridge with no audio of it: hello ack 0 → replay);
//   - restart(): the bridge process restarts (every take forgotten).
//
// Live words (`autoWords`): one final word "w<k>" per 25 frames received
// (0.5 s of audio), and the final transcript is every word of the complete
// take — so "no word lost" is checkable as w1..wN, each exactly once.
// A take that asks for word times (start.words, as the web does since
// 2026-12-25) gets them as the bridge sends them: [text, start_s, end_s] on
// the take's clock — w<k> spoken over [(k-1)·0.5 + 0.1, k·0.5 - 0.1] — on
// live words and on the default final. `finalWords(take)` sets the final's.

export const FRAMES_PER_WORD = 25;

export async function installDictationBridge(page, opts = {}) {
  const bridge = {
    /** 'ok' | 'refuse' (503) | 'hang' (never answers). */
    admit: opts.admit ?? 'ok',
    autoWords: opts.autoWords ?? true,
    /** (take) => final text; default: the words of the whole take. */
    finalText: null,
    /** (take) => the final's word times (a take that asked); default: those
     *  of the default final, none with a custom finalText. */
    finalWords: null,
    finalDelayMs: 150,
    /** Answer finish with an error instead. */
    finalError: null,
    /** Accept frames but never ack (a dead path). */
    silent: false,
    takes: new Map(),
    sockets: [],
    admissions: 0,
    admitted: 0,
    firstAdmissionAt: null,
    starts: [],
    finishes: [],
    protocolErrors: [],
    heldAdmissions: [],
    interims: 0,
    replyFromPage: false,
    /** Sockets whose take started (the hello was answered). */
    started() { return this.sockets.filter((x) => x.take).length; },

    words(take) {
      const n = Math.ceil(take.seq / FRAMES_PER_WORD);
      return Array.from({ length: n }, (_, i) => `w${i + 1}`).join(' ');
    },
    /** Word k's times on the take clock. */
    timed(k) { return [`w${k}`, Math.round(((k - 1) * 0.5 + 0.1) * 1000) / 1000, Math.round((k * 0.5 - 0.1) * 1000) / 1000]; },
    take() { return [...this.takes.values()].at(-1) ?? null; },
    openSockets() { return this.sockets.filter((s) => !s.closed); },
    /** Send an event to the newest open socket. */
    say(env) {
      const s = this.openSockets().at(-1);
      if (s) s.ws.send(JSON.stringify(env));
      return !!s;
    },
    /** The network drops every open socket (abnormal closure: takes kept). */
    dropAll() {
      for (const s of this.openSockets()) { s.closed = true; s.ws.close({ code: 1011, reason: 'drop' }).catch(() => {}); }
    },
    releaseHeld() { for (const r of this.heldAdmissions.splice(0)) r(); },
    /** The bridge restarts: every socket drops, every take is forgotten. */
    restart() { this.dropAll(); this.takes.clear(); },
    /** Host-observable: frames arrive now, at the pace of speech (≤ 35 in the
     *  last 500 ms) — the link is in step, not draining a backlog. */
    inStep() {
      const now = Date.now();
      this.arrivals = this.arrivals.filter((t) => now - t < 500);
      return now - this.lastFrameAt < 150 && this.arrivals.length > 0 && this.arrivals.length <= 35;
    },
    lastFrameAt: 0,
    arrivals: [],
  };

  function reject(s, code = 'protocol') {
    bridge.protocolErrors.push(code);
    if (s.take) bridge.takes.delete(s.take.id);
    try { s.ws.send(JSON.stringify({ type: 'error', code })); } catch { /* closed */ }
    s.closed = true;
    s.ws.close({ code: 1002 }).catch(() => {});
  }

  await page.route('**/api/rtc/dictation', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    bridge.admissions++;
    if (bridge.firstAdmissionAt === null) bridge.firstAdmissionAt = Date.now();
    if (bridge.admit === 'hang') {
      await new Promise((r) => bridge.heldAdmissions.push(r));
      if (bridge.admit !== 'ok') return route.abort().catch(() => {});
    }
    if (bridge.admit === 'refuse') return route.fulfill({ status: 503, body: '' });
    bridge.admitted++;
    return route.fulfill({ status: 204, body: '' });
  });

  await page.routeWebSocket(/\/api\/rtc\/dictation$/, (ws) => {
    const s = { ws, take: null, closed: false, at: Date.now() };
    bridge.sockets.push(s);
    ws.onClose((code) => {
      s.closed = true;
      const take = s.take;
      if (take && take.socket === s) {
        take.socket = null;
        if (code === 1000) bridge.takes.delete(take.id);
      }
    });
    ws.onMessage((message) => {
      if (s.closed) return;
      if (typeof message === 'string') {
        let msg;
        try { msg = JSON.parse(message); } catch { return reject(s); }
        if (!s.take) {
          if (msg.type !== 'start' || msg.sample_rate !== 16000 || !msg.take_id || !(msg.resume_from >= 1)) return reject(s);
          bridge.starts.push({ take: msg.take_id, resume: msg.resume_from, chat: msg.chat_id, at: Date.now() });
          let take = bridge.takes.get(msg.take_id);
          if (!take) {
            if (msg.resume_from !== 1) return reject(s);
            take = { id: msg.take_id, chat: msg.chat_id, seq: 0, socket: null, finishing: false, nonSilent: 0, dupes: 0, frames: 0, timed: msg.words === true };
            bridge.takes.set(take.id, take);
          }
          if (take.chat !== msg.chat_id || msg.resume_from > take.seq + 1) return reject(s);
          if (take.socket && take.socket !== s) { take.socket.closed = true; take.socket.ws.close({ code: 1011 }).catch(() => {}); }
          take.socket = s;
          s.take = take;
          ws.send(JSON.stringify({ type: 'ack', seq: take.seq }));
          return;
        }
        const take = s.take;
        if (msg.type !== 'finish') return reject(s);
        take.finishing = true;
        bridge.finishes.push({ take: take.id, twoPass: msg.two_pass, seq: take.seq, at: Date.now() });
        ws.send(JSON.stringify({ type: 'ack', seq: take.seq }));
        void (async () => {
          // Compat (ported data-channel smokes): the page says how to answer,
          // in window.__DF_REPLY__ = { text, delayMs } (null: never).
          if (bridge.replyFromPage) {
            const r = await page.evaluate(() => window.__DF_REPLY__ ?? null).catch(() => null);
            if (!r) return;
            await new Promise((res) => setTimeout(res, r.delayMs ?? 300));
            if (s.closed) return;
            ws.send(JSON.stringify({ type: 'dictation-final', id: take.id, text: r.text }));
            s.closed = true;
            bridge.takes.delete(take.id);
            ws.close({ code: 1000 }).catch(() => {});
            return;
          }
          await new Promise((res) => setTimeout(res, bridge.finalDelayMs));
          if (s.closed) return;
          const words = !take.timed ? null : bridge.finalWords ? bridge.finalWords(take)
            : bridge.finalText ? null : Array.from({ length: Math.ceil(take.seq / FRAMES_PER_WORD) }, (_, i) => bridge.timed(i + 1));
          const env = bridge.finalError
            ? { type: 'dictation-final', id: take.id, error: bridge.finalError }
            : { type: 'dictation-final', id: take.id, text: bridge.finalText ? bridge.finalText(take) : bridge.words(take), ...(words && { words }) };
          ws.send(JSON.stringify(env));
          s.closed = true;
          bridge.takes.delete(take.id);
          ws.close({ code: 1000 }).catch(() => {});
        })();
        return;
      }
      const take = s.take;
      if (!take) return reject(s);
      const buf = Buffer.from(message);
      if (buf.length !== 644 || take.finishing) return reject(s);
      const seq = buf.readUInt32BE(0);
      if (seq < 1 || seq > take.seq + 1) return reject(s);
      take.frames++;
      bridge.lastFrameAt = Date.now();
      bridge.arrivals.push(bridge.lastFrameAt);
      if (bridge.arrivals.length > 200) bridge.arrivals.splice(0, 100);
      if (seq <= take.seq) { take.dupes++; }
      else {
        take.seq = seq;
        for (let i = 4; i < 644; i += 2) { if (buf.readInt16LE(i) !== 0) { take.nonSilent++; break; } }
        const k = Math.ceil(seq / FRAMES_PER_WORD);
        const words = take.timed ? { words: [bridge.timed(k)] } : {};
        if (bridge.autoWords && seq % FRAMES_PER_WORD === 0) {
          ws.send(JSON.stringify({ type: 'transcript', role: 'user', text: `w${k}`, is_final: true, ...words }));
        } else if (bridge.autoWords && seq % FRAMES_PER_WORD === 12) {
          // The word in progress, as an interim, before its final.
          ws.send(JSON.stringify({ type: 'transcript', role: 'user', text: `w${k}`, is_final: false, ...words }));
          bridge.interims++;
        }
      }
      if (seq % 10 === 0 && !bridge.silent) ws.send(JSON.stringify({ type: 'ack', seq: take.seq }));
    });
  });
  return bridge;
}

/** The w<k> words in `text`, in order (case-insensitive). */
export function wordsIn(text) {
  return [...String(text).matchAll(/\bw(\d+)\b/gi)].map((m) => Number(m[1]));
}

/** Every word 1..n exactly once and in order. */
export function completeRun(nums) {
  return nums.length > 0 && nums.every((n, i) => n === i + 1);
}

/** For the smokes ported from the WebRTC data-channel fake (2026-12-24): the
 *  same in-page surface they used — window.__bridge(env) speaks on the newest
 *  dictation socket, window.__DF_REPLY__ = { text, delayMs } answers a finish
 *  (null: never) — over the mock socket above, with no live words of its own. */
export async function installDictationBridgeCompat(page) {
  const bridge = await installDictationBridge(page, { autoWords: false });
  bridge.replyFromPage = true;
  await page.exposeFunction('__bridgeSay', (env) => bridge.say(env));
  await page.addInitScript(() => {
    window.__DF_REPLY__ = null;
    window.__bridge = (env) => window.__bridgeSay(env);
  });
  return bridge;
}

/** Wait (host side) until more than `n` dictation sockets have started a take. */
export async function waitSocketStarted(page, bridge, n, label) {
  const t0 = Date.now();
  while (bridge.started() <= n) {
    if (Date.now() - t0 > 8_000) throw new Error(`${label}: no dictation socket opened`);
    await page.waitForTimeout(25);
  }
}
