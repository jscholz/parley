// The responsiveness watch (src/perfWatch.ts) must report, to the debug
// relay, the three things it exists to catch on a user's real machine:
//   1. a slow keystroke, split into waiting-for-the-main-thread vs handlers,
//   2. a long frame, with the script that ran in it,
//   3. a programmatic scroll that drags a reader who scrolled up back
//      toward the bottom — with the writer's stack — and NOT a jump the
//      user asked for.
// Field 2026-11-29: typing lag "even when the agent isn't talking" could
// not be reproduced in any clean tab; this instrument is how the cause
// gets named from the field. If it silently stops reporting, the next
// investigation starts from nothing again.

import { waitForReady, openSidebar, clickRow, assert, pollUntil } from './lib.mjs';

export const NAME = 'perf-watch-reports-field-incidents';
export const DESCRIPTION = 'The responsiveness watch reports slow keystrokes, long frames (with the script) and scroll yanks (with the writer) to the debug relay';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'mock-perf-watch';

export function MOCK_SETUP(mock) {
  const messages = [];
  for (let i = 0; i < 40; i++) {
    messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `row ${i} — `.repeat(40), message_id: `pw-${i}`, parley_id: `pw-${i}`, timestamp: Date.now() / 1000 - (40 - i) * 60 });
  }
  mock.addChat(CHAT, { title: 'Perf watch', source: 'parley', messages, lastActiveAt: Date.now() - 60_000 });
}

export default async function run({ page, log }) {
  const records = [];
  page.on('request', (req) => {
    if (req.method() !== 'POST' || !req.url().endsWith('/api/debug/logs')) return;
    try {
      const body = JSON.parse(req.postData() || '{}');
      if (!String(body.sid || '').startsWith('perf-')) return;
      for (const line of body.lines || []) records.push(JSON.parse(line));
    } catch { /* not ours */ }
  });
  const flushAndWaitFor = async (kind, label) => {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      await page.evaluate(() => window.__parleyPerfFlush?.());
      await page.waitForTimeout(250);
      const hit = records.find((r) => r.kind === kind);
      if (hit) return hit;
    }
    throw new Error(`${label}: no '${kind}' record reached the debug relay (got kinds: ${[...new Set(records.map((r) => r.kind))].join(', ') || 'none'})`);
  };

  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await page.waitForSelector('#transcript .line[data-key="pw-39"]', { timeout: 8000 });
  await page.waitForTimeout(800);

  // ── 1 + 2: a keystroke whose handler blocks the main thread ──────────
  await page.evaluate(() => {
    const el = document.getElementById('composer-input');
    el.focus();
    el.addEventListener('keydown', function slowOnce() {
      el.removeEventListener('keydown', slowOnce);
      const t0 = performance.now(); while (performance.now() - t0 < 260) { /* block */ }
    });
  });
  await page.keyboard.press('a');
  const slow = await flushAndWaitFor('slow-input', 'slow keystroke');
  assert(slow.event === 'keydown' && slow.ms >= 200 && slow.handlersMs >= 200,
    `slow-input should describe the blocked keydown: ${JSON.stringify(slow)}`);
  assert(slow.target === '#composer-input', `slow-input should name its target: ${slow.target}`);
  assert(slow.ctx && typeof slow.ctx.rows === 'number' && slow.ctx.rows >= 40 && slow.ctx.composerFocused === true && typeof slow.ctx.domNodes === 'number',
    `every record carries context: ${JSON.stringify(slow.ctx)}`);
  log(`slow keystroke reported: ${slow.ms} ms (waited ${slow.waitedMs}, handlers ${slow.handlersMs}) ✓`);

  const frame = await flushAndWaitFor('long-frame', 'long frame');
  assert(frame.ms >= 200 && Array.isArray(frame.scripts), `long-frame record malformed: ${JSON.stringify(frame)}`);
  log(`long frame reported: ${frame.ms} ms, script ${frame.scriptMs} ms, top ${JSON.stringify(frame.scripts[0] || null)} ✓`);

  // ── 3: scroll yank ────────────────────────────────────────────────────
  const box = await page.locator('#transcript').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let k = 0; k < 6; k++) { await page.mouse.wheel(0, -120); await page.waitForTimeout(30); }
  await page.waitForTimeout(700);   // past the 400 ms "user just acted" window
  const before = records.filter((r) => r.kind === 'scroll-yank').length;
  await page.evaluate(() => new Promise((resolve) => setTimeout(function rogueWriter() {
    const t = document.getElementById('transcript'); t.scrollTo({ top: t.scrollHeight, behavior: 'instant' }); resolve();
  }, 0)));
  const yank = await flushAndWaitFor('scroll-yank', 'scroll yank');
  assert(yank.movedPx > 80 && Array.isArray(yank.stack) && yank.stack.length > 0,
    `scroll-yank should carry distance and the writer's stack: ${JSON.stringify(yank)}`);
  assert(yank.stack.join(' ').includes('rogueWriter'), `the stack should name the writer: ${JSON.stringify(yank.stack)}`);
  log(`scroll yank reported: moved ${yank.movedPx}px via ${yank.stack[0]} ✓`);

  // A jump the user asks for is not a yank.
  for (let k = 0; k < 6; k++) { await page.mouse.wheel(0, -120); await page.waitForTimeout(30); }
  await page.waitForTimeout(700);
  const n1 = records.filter((r) => r.kind === 'scroll-yank').length;
  await page.locator('#scroll-to-bottom, .scroll-to-bottom').first().click();
  await pollUntil(page, async () => (await import('/build/chat.mjs')).isPinnedToBottom(), undefined, { label: 'jump button did not reach the bottom' });
  await page.evaluate(() => window.__parleyPerfFlush?.());
  await page.waitForTimeout(600);
  const n2 = records.filter((r) => r.kind === 'scroll-yank').length;
  assert(n2 === n1, `a user-requested jump to the bottom was reported as a yank (${n1} → ${n2}; before the test: ${before})`);
  log('a user-requested jump is not reported ✓');
}
