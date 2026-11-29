// Typing stays responsive in a chat with a long cached history: right
// after a reload, at rest, while adding lines, while a reply streams, and
// right after switching back to the chat — because only a bounded part of
// the cache is put on screen (transcript/index.ts, "Bounded mount").
//
// Field 2026-11-29 (responsiveness watch, his Mac, build 14b0dd0): his main
// chat held 929 rows / 79,000 DOM nodes — the whole per-chat cache was
// mounted at every open. After a reload, keys waited 126–251 ms for the
// main thread while that happened.
//
// Rig 2026-11-29 (headless Chromium, accessibility mode on), 930 cached
// rows, everything mounted → bounded (150 mounted):
//   worst key after reload          328 ms   →  48 ms
//   worst key after switching back  320–400  →  32 ms
//   longest block during a stream   330 ms   →  none
//   at rest / new lines             one frame before and after
// CPU profile before: browser style/layout/accessibility work and DOM
// calls (querySelector, getBoundingClientRect, addLine), not store or
// projection logic — the cost follows what is MOUNTED, not what is cached.
// The rig is milder than his Mac; it reproduces the scaling.
//
// In the suite this runs with a loose key budget (machine load) and pins
// the cause: a 930-row cached chat never has more than ~200 rows on screen
// at open, after a reload or after switching back. To reproduce the
// numbers above:
//   PROBE_BUDGET_MS=100 SMOKE_EXTRA_ARGS=--force-renderer-accessibility \
//     npm run smoke:isolated -- long-chat-stays-responsive
//   PROBE_ROWS=150 for the small-chat comparison; PROBE_PROFILE=1 adds a
//   CPU profile of the stream and switch phases; PROBE_ATTRIBUTE=1 lists
//   long frames as the field watch saw them; localStorage
//   parley_mount_all=1 in the app restores mount-everything.
import { waitForReady, openSidebar, clickRow, pollUntil, assert } from './lib.mjs';

export const NAME = 'long-chat-stays-responsive';
export const DESCRIPTION = 'Typing in a long cached chat costs about a frame per key after reload, at rest and during a stream';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:long-chat-probe';
const OTHER = 'parley:long-chat-probe-other';
const ROWS = Number(process.env.PROBE_ROWS || 930);
const BUDGET_MS = Number(process.env.PROBE_BUDGET_MS || 200);
const MAX_MOUNTED = 200;

function reply(i) {
  if (i % 7 === 0) return `Short answer ${i}: yes, and here is one sentence of why that holds for item ${i}.`;
  return [
    `### Point ${i}`, '',
    `Paragraph about item ${i} with enough words to wrap across a couple of lines, a [link](https://example.com/${i}) and \`code_${i}()\`.`, '',
    '| metric | Q1 | Q2 | Q3 |', '|---|---|---|---|', `| revenue ${i} | 1.2 | 3.4 | 5.6 |`, `| burn ${i} | 0.4 | 0.5 | 0.6 |`, `| runway ${i} | 18 | 17 | 16 |`, `| margin ${i} | 61 | 63 | **66** |`, '',
    '```python', `def f_${i}(x):`, '    return x * 2', '```', '',
    `- takeaway ${i}.1 with **bold** and \`code\``, `- takeaway ${i}.2 with a [source](https://example.com/s${i})`, `- takeaway ${i}.3`, `- takeaway ${i}.4 in *italics*`, '',
    `1. first step for ${i}`, `2. second step for ${i}`, `3. third step with **emphasis**`, '',
    `> quoted remark about item ${i}, long enough to wrap onto a second line of the bubble.`,
  ].join('\n');
}

function build() {
  const t0 = Math.floor(Date.now() / 1000) - ROWS * 45;
  const messages = [];
  for (let i = 0; i < ROWS; i++) {
    if (i % 2 === 0) messages.push({ role: 'user', content: `question ${i}: what about the ${i}th thing, and does it change the plan?`, parley_id: `umsg_lc${i}`, timestamp: t0 + i * 45 });
    else messages.push({ role: 'assistant', content: reply(i), message_id: `msg_lc${i}`, timestamp: t0 + i * 45 });
  }
  messages.push({ role: 'assistant', content: 'LAST ROW MARKER', message_id: 'msg_lc_last', timestamp: t0 + ROWS * 45 });
  return messages;
}
const MESSAGES = build();

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'Long chat probe', source: 'parley', messages: MESSAGES, lastActiveAt: Date.now() - 1000 });
  mock.addChat(OTHER, { title: 'Small chat', source: 'parley', lastActiveAt: Date.now() - 5000, messages: [
    { role: 'user', content: 'hi', parley_id: 'umsg_lco', timestamp: MESSAGES[0].timestamp }, { role: 'assistant', content: 'SMALL CHAT MARKER', message_id: 'msg_lco', timestamp: MESSAGES[0].timestamp + 1 } ] });
  mock.setAutoReplyEnabled?.(false);
}

const OBSERVE = () => {
  window.__keys = [];
  new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === 'keydown') window.__keys.push({ at: e.startTime, dur: e.duration, wait: e.processingStart - e.startTime }); })
    .observe({ type: 'event', durationThreshold: 16, buffered: true });
  window.__lt = [];
  new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push({ start: e.startTime, dur: e.duration }); }).observe({ type: 'longtask', buffered: true });
};
const stats = (page, since) => page.evaluate((s) => {
  const ks = window.__keys.filter((k) => k.at >= s).map((k) => k.dur).sort((a, b) => a - b);
  const lt = window.__lt.filter((e) => e.start >= s);
  const q = (p) => Math.round(ks[Math.min(ks.length - 1, Math.floor(ks.length * p))] || 0);
  return { slow: ks.filter((d) => d >= 100).length, n16: ks.length, p50: q(0.5), p90: q(0.9), max: Math.round(ks[ks.length - 1] || 0),
    blockMax: Math.round(Math.max(0, ...lt.map((e) => e.dur))), blockTotal: Math.round(lt.reduce((a, e) => a + e.dur, 0)) };
}, since);
const now = (page) => page.evaluate(() => performance.now());
const shape = (page) => page.evaluate(() => ({ rows: document.querySelectorAll('#transcript .line').length, nodes: document.getElementsByTagName('*').length }));
const fmt = (label, sent, r) => `${label}: ${sent} keys sent, ${r.slow} took ≥100 ms (p50 ${r.p50}, p90 ${r.p90}, worst ${r.max} ms; keys under 16 ms are not reported); longest main-thread block ${r.blockMax} ms, total ${r.blockTotal} ms`;

// PROBE_PROFILE=1: CPU-profile a phase and log where the time went.
async function profiled(page, log, label, fn) {
  if (!process.env.PROBE_PROFILE) return fn();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 500 }); await cdp.send('Profiler.start');
  const out = await fn();
  const { profile } = await cdp.send('Profiler.stop');
  const dt = profile.timeDeltas || []; const self = new Map(); const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  profile.samples.forEach((id, i) => { const n = byId.get(id); const f = n.callFrame; const key = `${f.functionName || '(anon)'} ${(f.url || '').split('/').pop()}:${f.lineNumber}`; self.set(key, (self.get(key) || 0) + (dt[i] || 0) / 1000); });
  const top = [...self.entries()].filter(([k]) => !/^\(idle\)/.test(k)).sort((a, b) => b[1] - a[1]).slice(0, 14);
  log(`   profile ${label}: ` + top.map(([k, ms]) => `${k} ${Math.round(ms)}ms`).join(' | '));
  await cdp.detach();
  return out;
}

export default async function run({ page, log, mock }) {
  await page.addInitScript(OBSERVE);
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, () => /LAST ROW MARKER/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 30000, label: 'chat did not paint' });
  await page.waitForTimeout(3000);   // the app's own cache write settles (one 200-row page)

  // Grow the cached transcript to the whole history, in the app's own IDB
  // cache format (rows as the history endpoint serves them) — the shape
  // of a chat used daily for months. Same method as big-cache-boot-no-freeze.
  const rows = MESSAGES.map((m, i) => ({ id: m.message_id != null ? m.message_id : 1000 + i, role: m.role, content: m.content, timestamp: m.timestamp, ...(m.parley_id ? { parley_id: m.parley_id } : {}) }));
  const seeded = await page.evaluate(async ({ cid, rows }) => {
    const db = await new Promise((resolve, reject) => { const req = indexedDB.open('parley-sessions'); req.onerror = () => reject(req.error); req.onsuccess = () => resolve(req.result); });
    const cur = await new Promise((resolve, reject) => { const g = db.transaction('messages', 'readonly').objectStore('messages').get(cid); g.onsuccess = () => resolve(g.result); g.onerror = () => reject(g.error); });
    if (!cur) { db.close(); return 0; }
    const next = { ...cur, messages: rows, pagination: { ...cur.pagination, firstId: 1000, hasMore: false, partial: false }, updatedAt: Date.now() };
    await new Promise((resolve, reject) => { const tx = db.transaction('messages', 'readwrite'); tx.objectStore('messages').put(next); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
    db.close();
    return rows.length;
  }, { cid: CHAT, rows });
  assert(seeded > 0, 'the app wrote no cache record to grow');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await pollUntil(page, () => /LAST ROW MARKER/.test(document.getElementById('transcript')?.textContent || '') && document.querySelectorAll('#transcript .line').length >= 100, null, { timeout: 60000, label: 'history did not mount from the cache' });
  await page.waitForTimeout(8000);   // mounting settles
  const s0 = await shape(page);
  log(`chat of ${ROWS} messages (${seeded} cached): ${s0.rows} rows / ${s0.nodes} DOM nodes on screen`);
  const bounded = ROWS > MAX_MOUNTED + 40;
  if (bounded) assert(s0.rows <= MAX_MOUNTED, `a ${ROWS}-row cached chat opened with ${s0.rows} rows on screen (at most ${MAX_MOUNTED})`);
  await page.waitForTimeout(3000);   // snapshot persist settles

  // A. Reload, then type through the first seconds. As in the field: the
  // view was scrolled up, and the chat moved on while the tab was away.
  await page.evaluate((px) => { const t = document.getElementById('transcript'); t.scrollTop = t.scrollHeight - t.clientHeight - px; t.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })); }, Number(process.env.PROBE_SCROLL_UP || 2800));
  await page.waitForTimeout(2500);   // scroll position save settles
  const chat = mock.getChat(CHAT);
  const ts = Math.floor(Date.now() / 1000);
  for (let k = 0; k < Number(process.env.PROBE_NEW_ROWS ?? 4); k++) {
    chat.messages.push(k % 2 === 0
      ? { role: 'user', content: `while you were away ${k}`, parley_id: `umsg_lc_new${k}`, timestamp: ts + k }
      : { role: 'assistant', content: reply(9000 + k), message_id: `msg_lc_new${k}`, timestamp: ts + k });
  }
  await page.reload({ waitUntil: 'domcontentloaded' });
  await pollUntil(page, () => !!document.getElementById('composer-input') && document.querySelectorAll('#transcript .line').length > 0, null, { timeout: 30000, label: 'boot resume did not paint' });
  await page.focus('#composer-input');
  const tA = await now(page);
  const track = [];
  for (let i = 0; i < 100; i++) { await page.keyboard.type('a', { delay: 0 }); await page.waitForTimeout(70); if (i % 5 === 0) track.push((await shape(page)).rows); }
  const a = await stats(page, tA);
  log(fmt('A after reload (first ~9 s)', 100, a) + `; rows on screen over time ${track.join('→')}`);

  await page.waitForTimeout(6000);

  // B. At rest.
  const tB = await now(page);
  for (let i = 0; i < 40; i++) { await page.keyboard.type('b'); await page.waitForTimeout(60); }
  const b = await stats(page, tB);
  log(fmt('B at rest', 40, b));

  // C. New lines and deleting them (the composer resizes).
  const tC = await now(page);
  for (let i = 0; i < 8; i++) { await page.keyboard.press('Shift+Enter'); await page.waitForTimeout(80); }
  for (let i = 0; i < 8; i++) { await page.keyboard.press('Backspace'); await page.waitForTimeout(80); }
  const c = await stats(page, tC);
  log(fmt('C new lines + deletes', 16, c));

  // D. While a reply streams: tool rows, then 120 chunks at ~40 per second.
  const tD = await now(page);
  const MSG = 'msg_lc_stream';
  mock.pushEnvelope({ type: 'turn_start', chat_id: CHAT });
  let soFar = '';
  await profiled(page, log, 'D stream', async () => {
  const stream = (async () => {
    for (let i = 0; i < 120; i++) {
      soFar += `chunk ${i} of the streamed reply with a few more words. `;
      mock.pushEnvelope({ type: 'reply_delta', chat_id: CHAT, message_id: MSG, text: soFar });
      await new Promise((r) => setTimeout(r, 25));
    }
    mock.pushEnvelope({ type: 'reply_final', chat_id: CHAT, message_id: MSG });
    mock.pushEnvelope({ type: 'turn_end', chat_id: CHAT });
  })();
  for (let i = 0; i < 45; i++) { await page.keyboard.type('d'); await page.waitForTimeout(60); }
  await stream;
  });
  await page.waitForTimeout(500);
  const d = await stats(page, tD);
  log(fmt('D while a reply streams', 45, d));
  // E. Switch to another chat and back, typing as the long chat re-opens.
  await openSidebar(page);
  await clickRow(page, OTHER);
  await pollUntil(page, () => /SMALL CHAT MARKER/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 10000, label: 'small chat did not paint' });
  await page.waitForTimeout(1500);
  const profE = process.env.PROBE_PROFILE ? await page.context().newCDPSession(page) : null;
  if (profE) { await profE.send('Profiler.enable'); await profE.send('Profiler.setSamplingInterval', { interval: 500 }); await profE.send('Profiler.start'); }
  await clickRow(page, CHAT);
  await pollUntil(page, () => !/SMALL CHAT MARKER/.test(document.getElementById('transcript')?.textContent || '') && document.querySelectorAll('#transcript .line').length > 5, null, { timeout: 10000, label: 'long chat did not re-open' });
  await page.focus('#composer-input');
  const tE = await now(page);
  const trackE = [];
  for (let i = 0; i < 80; i++) { await page.keyboard.type('e'); await page.waitForTimeout(70); if (i % 5 === 0) trackE.push((await shape(page)).rows); }
  if (profE) {
    const { profile } = await profE.send('Profiler.stop');
    const dt = profile.timeDeltas || []; const self = new Map(); const byId = new Map(profile.nodes.map((n) => [n.id, n]));
    profile.samples.forEach((id, i) => { const f = byId.get(id).callFrame; const key = `${f.functionName || '(anon)'} ${(f.url || '').split('/').pop()}:${f.lineNumber}`; self.set(key, (self.get(key) || 0) + (dt[i] || 0) / 1000); });
    const top = [...self.entries()].filter(([k]) => !/^\(idle\)/.test(k)).sort((x, y) => y[1] - x[1]).slice(0, 14);
    log('   profile E switch back: ' + top.map(([k, ms]) => `${k} ${Math.round(ms)}ms`).join(' | '));
  }
  const e = await stats(page, tE);
  log(fmt('E after switching back (first ~7 s)', 80, e) + `; rows on screen over time ${trackE.join('→')}`);

  if (process.env.PROBE_ATTRIBUTE) {
    const frames = await page.evaluate(() => { const p = window.__parleyPerf; const recs = Array.isArray(p) ? p : (p?.records?.() ?? p?.records ?? p?.buffer ?? []); return recs.filter((r) => r.kind === 'long-frame').map((r) => ({ ms: r.ms, scriptMs: r.scriptMs, renderMs: r.renderMs, rows: r.ctx?.rows, scripts: (r.scripts || []).map((x) => `${x.src} ${x.fn || ''} via ${x.via} ${x.ms}ms forcedLayout ${x.forcedLayoutMs}ms`) })); });
    for (const f of frames) log(`   long frame ${f.ms} ms (script ${f.scriptMs}, render ${f.renderMs}, rows ${f.rows}): ${f.scripts.join(' | ')}`);
  }
  const s1 = await shape(page);
  log(`end state: ${s1.rows} rows / ${s1.nodes} DOM nodes`);

  if (bounded) {
    assert(Math.max(...track) <= MAX_MOUNTED, `after a reload the chat had ${Math.max(...track)} rows on screen (at most ${MAX_MOUNTED})`);
    assert(Math.max(...trackE) <= MAX_MOUNTED, `after switching back the chat had ${Math.max(...trackE)} rows on screen (at most ${MAX_MOUNTED})`);
  }
  for (const [label, r] of [['after reload', a], ['at rest', b], ['new lines', c], ['streaming', d], ['after switching back', e]]) {
    assert(r.max < BUDGET_MS, `${label}: a key took ${r.max} ms to reach the screen (budget ${BUDGET_MS} ms) with ${s1.rows} rows mounted`);
  }
}
