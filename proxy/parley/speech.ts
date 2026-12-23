// GET /api/parley/speech/<chat>/<message>?voice=<model>
//
// One reply, read aloud, as ONE audio stream (2026-12-13). The server
// fetches the message, strips what does not read well, cuts it into
// sentence-sized pieces, synthesizes them a few at a time and sends the
// MP3 as it arrives, so a client is just an audio element (web) or the
// system player (iOS): no chunk scheduling, no per-client cache, and the
// same start time everywhere. The first piece is passed through as it
// streams in, so sound starts on Deepgram's first bytes.
//
// A finished stream is kept under <dataHome>/speech-cache/<sha256>.mp3
// (keyed by provider + voice + prepared text) and served from there afterwards with
// Content-Length and Range, which is what makes seeking and instant
// replay work, on every device. The cache is trimmed oldest-first.
//
// Before this, each client asked POST /tts once per ~260-character piece
// and waited for each WHOLE piece; Deepgram delivers at about spoken
// speed, so the first word took 5-10 s. /tts stays for text that is not a
// saved message.
import { buffer } from 'node:stream/consumers';
import { DEEPGRAM_AURA_ID, SynthesisError, type ReadAloud } from './readAloud.ts';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { dataHome } from '../dataHome.mjs';
import { getUpstream } from './index.ts';
import type { UpstreamAgent } from './upstream.ts';
import { chunkForSpeech, cleanForSpeech } from './speechText.ts';

export const SPEECH_CACHE_MAX_BYTES = 300 * 1024 * 1024;
const VOICE_RE = /^[A-Za-z0-9-]{1,64}$/;
const ID_RE = /^[A-Za-z0-9._@:-]{1,128}$/;
const AHEAD = 3;

export interface SpeechDeps {
  readAloud: ReadAloud;
  upstream?: UpstreamAgent | null;
  cacheDir?: string;
}

function json(res: any, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

export function speechCacheKey(provider: string, voice: string, prepared: string): string {
  // Deepgram clips predate provider IDs. Keep their original filenames.
  const prefix = provider === DEEPGRAM_AURA_ID ? '' : `${provider}\n`;
  return createHash('sha256').update(`${prefix}${voice}\n${prepared}`).digest('hex');
}

/** `bytes=a-b` against a file of `size` bytes; null when absent or unusable. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start: number;
  let end: number;
  if (m[1] === '') {                       // last N bytes
    const n = Number(m[2]);
    if (!n) return null;
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return null;
  return { start, end };
}

async function serveCached(req: any, res: any, file: string): Promise<boolean> {
  let stat;
  try { stat = await fs.stat(file); } catch { return false; }
  if (!stat.size) return false;
  const base = { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=86400' };
  const range = parseRange(req.headers?.range, stat.size);
  if (req.headers?.range && !range) {
    res.writeHead(416, { ...base, 'content-range': `bytes */${stat.size}` });
    res.end();
    return true;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : stat.size - 1;
  res.writeHead(range ? 206 : 200, {
    ...base, 'content-length': String(end - start + 1),
    ...(range ? { 'content-range': `bytes ${start}-${end}/${stat.size}` } : {}),
  });
  if (req.method === 'HEAD') { res.end(); return true; }
  const handle = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(end - start + 1);
    await handle.read(buf, 0, buf.length, start);
    res.end(buf);
  } finally { await handle.close(); }
  // Touch, so trimming keeps what is still being listened to.
  fs.utimes(file, new Date(), new Date()).catch(() => { /* best effort */ });
  return true;
}

/** Keep the cache under the cap, dropping the least recently used files. */
export async function trimSpeechCache(dir: string, maxBytes = SPEECH_CACHE_MAX_BYTES): Promise<void> {
  let names: string[];
  try { names = (await fs.readdir(dir)).filter((n) => n.endsWith('.mp3')); } catch { return; }
  const files = (await Promise.all(names.map(async (n) => {
    try { const s = await fs.stat(path.join(dir, n)); return { n, size: s.size, at: s.mtimeMs }; } catch { return null; }
  }))).filter(Boolean) as { n: string; size: number; at: number }[];
  let total = files.reduce((sum, f) => sum + f.size, 0);
  for (const f of files.sort((a, b) => a.at - b.at)) {
    if (total <= maxBytes) break;
    await fs.unlink(path.join(dir, f.n)).catch(() => { /* gone already */ });
    total -= f.size;
  }
}

export async function handleParleySpeech(req: any, res: any, chatId: string, itemId: string, deps: SpeechDeps): Promise<void> {
  if (!ID_RE.test(chatId) || !ID_RE.test(itemId)) return json(res, 400, { error: 'invalid id' });
  const url = new URL(req.url, 'http://x');
  const { readAloud } = deps;
  const voice = url.searchParams.get('voice') || readAloud.defaultVoice;
  if (!VOICE_RE.test(voice)) return json(res, 400, { error: 'invalid voice' });
  const upstream = deps.upstream === undefined ? getUpstream() : deps.upstream;
  if (!upstream || typeof upstream.getMessage !== 'function') return json(res, 404, { error: 'not available' });

  let item;
  try { item = await upstream.getMessage(chatId, itemId); } catch (e: any) {
    console.warn('[parley] speech: message fetch failed:', e?.message);
    return json(res, 502, { error: 'upstream error' });
  }
  if (!item) return json(res, 404, { error: 'not found' });
  const prepared = cleanForSpeech(typeof item.content === 'string' ? item.content : '', item.job, item.role);
  const pieces = chunkForSpeech(prepared);
  if (!pieces.length) return json(res, 422, { error: 'nothing to read' });

  const dir = deps.cacheDir || path.join(dataHome(), 'speech-cache');
  const file = path.join(dir, `${speechCacheKey(readAloud.id, voice, prepared)}.mp3`);
  if (await serveCached(req, res, file)) return;
  if (req.method === 'HEAD') {
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'accept-ranges': 'none' });
    res.end();
    return;
  }
  if (readAloud.unavailableReason) return unavailable(res, readAloud.unavailableReason);

  const signal = abortOnClose(res);
  const ask = (text: string) => readAloud.synthesize(text, voice, signal);
  // Pieces after the first are fetched whole, a few ahead, while earlier ones are being sent.
  const whole = new Map<number, Promise<Buffer>>();
  const startWhole = (i: number) => {
    if (i <= 0 || i >= pieces.length || whole.has(i)) return;
    const p = ask(pieces[i]).then(buffer);
    p.catch(() => { /* reported where it is awaited */ });
    whole.set(i, p);
  };

  const collected: Buffer[] = [];
  try {
    const first = await ask(pieces[0]);
    res.writeHead(200, { 'content-type': 'audio/mpeg', 'cache-control': 'no-store', 'accept-ranges': 'none' });
    for (let i = 1; i <= AHEAD; i++) startWhole(i);
    for await (const value of first) {
      const buf = Buffer.from(value);
      collected.push(buf);
      res.write(buf);
    }
    for (let i = 1; i < pieces.length; i++) {
      startWhole(i);
      const buf = await whole.get(i)!;
      startWhole(i + AHEAD);
      collected.push(buf);
      res.write(buf);
    }
    res.end();
  } catch (e: any) {
    if (!res.headersSent && e instanceof SynthesisError) {
      console.error(`[parley] speech: ${readAloud.id} ${e.status}: ${e.message.slice(0, 200)}`);
      return json(res, 502, { error: 'tts_failed', status: e.status });
    }
    if (!signal.aborted) console.warn('[parley] speech: stream failed:', e?.message);
    if (!res.headersSent) return json(res, 502, { error: 'tts_failed' });
    res.end();        // the listener gets what was produced; nothing is cached
    return;
  }
  // Keep the finished clip. Written beside its final name, then renamed, so a reader never sees half a file.
  try {
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, Buffer.concat(collected));
    await fs.rename(tmp, file);
    await trimSpeechCache(dir);
  } catch (e: any) {
    console.warn('[parley] speech: cache write failed:', e?.message);
  }
}

function unavailable(res: any, message: string) {
  json(res, 501, { error: 'read_aloud_unavailable', message });
}

function abortOnClose(res: any): AbortSignal {
  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });
  if (res.destroyed) abort.abort();
  return abort.signal;
}

export function handleTts(req: any, res: any, readAloud: ReadAloud) {
  let body = '';
  req.on('data', chunk => { body += chunk; if (body.length > 1e6) req.destroy(); });
  req.on('end', async () => {
    let payload;
    try { payload = JSON.parse(body); } catch { res.writeHead(400); res.end('invalid json'); return; }
    const text = (payload.text || '').toString().trim();
    const model = (payload.model || readAloud.defaultVoice).toString();
    if (!text) { res.writeHead(400); res.end('text required'); return; }
    if (text.length > 2000) { res.writeHead(400); res.end('text too long (>2000 chars)'); return; }
    if (readAloud.unavailableReason) return unavailable(res, readAloud.unavailableReason);

    const signal = abortOnClose(res);
    try {
      const stream = await readAloud.synthesize(text, model, signal);
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Cache-Control': 'no-cache',
        'Transfer-Encoding': 'chunked',
      });
      for await (const value of stream) res.write(Buffer.from(value));
      res.end();
    } catch (e) {
      if (signal.aborted) return;
      if (!res.headersSent && e instanceof SynthesisError) {
        console.error(`${readAloud.id} TTS error ${e.status}: ${e.message.slice(0, 200)}`);
        return json(res, 502, { error: 'tts_failed', status: e.status, message: e.message.slice(0, 300) });
      }
      console.error('TTS proxy error:', e);
      if (!res.headersSent) res.writeHead(500);
      res.end('tts proxy error');
    }
  });
  req.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end('upstream error'); });
}
