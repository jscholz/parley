// Contract: a page that stays open across a SERVER RESTART ends up
// consistent on its own — the next send gets its reply rendered live and
// the turn clears, with no reload and no lifecycle event (visibility /
// online / pageshow) to rescue it.
//
// Field report (production, 2027-01-01): page open while the proxy +
// gateway container restarted twice (~18 s down each). The next message
// showed a single tick and "Thinking" forever; the reply (dispatched by
// the server in 9.5 s) only appeared after a hard refresh.
//
// Boundary-adversarial on purpose: every window here is LARGER than what
// the replay ring or native EventSource retry can paper over, and the new
// server process restarts its id counter at 0 (stream.ts ids are
// process-local) so the client's old cursor is meaningless to it.
//
// Variants (each ends with a send whose reply must render live):
//   answered  - the endpoint ANSWERS non-200 while the process comes up
//               (reverse proxy / port-forward 502/503). EventSource fails
//               HARD (readyState CLOSED) and never retries natively.
//               Recovery signal is ONLY the 30 s health poll.
//   refused   - connection refused for longer than one native retry; the
//               EventSource keeps retrying and reattaches to a new
//               process whose ids restarted below the client's cursor.
//   midturn   - the process restarts while a turn is in flight: the
//               reply is produced by the new process while the page's
//               channel is down and must still land (reconcile), with
//               the turn status clearing.

import { waitForReady, openSidebar, clickRow, send, waitForDrawerQuiet, assert } from './lib.mjs';

export const NAME = 'stream-survives-server-restart';
export const DESCRIPTION = 'page open across a server restart (ids reset, channel hard-closed or refused) still renders the next reply live and clears the turn';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'mock-restart-chat';
const SEED = 'RESTART-SEED';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, {
    source: 'parley',
    title: 'Restart seed',
    messages: [
      { role: 'user', content: SEED, timestamp: Date.now() / 1000 - 60 },
      { role: 'assistant', content: 'ack', timestamp: Date.now() / 1000 - 59 },
    ],
    lastActiveAt: Date.now() - 60_000,
  });
}

const transcriptHas = (page, text, timeout) => page.waitForFunction(
  (m) => (document.getElementById('transcript')?.textContent || '').includes(m),
  text, { timeout, polling: 100 });

const isConnected = (page, want) => page.waitForFunction(
  (w) => window.__backend && window.__backend.isConnected() === w,
  want, { timeout: 10_000, polling: 100 });

async function expectLiveReply(page, text, why) {
  await send(page, text);
  try {
    await transcriptHas(page, `[mock] echo: ${text}`, 8_000);
  } catch {
    const state = await page.evaluate(() => ({
      pending: !!document.querySelector('#transcript .line.s0.pending'),
      text: (document.getElementById('transcript')?.textContent || '').slice(-200),
    }));
    assert(false, `BUG (${why}): reply never rendered after the server came back — page stuck (${JSON.stringify(state)})`);
  }
  // Turn status clears: the user's bubble is not left pending/working.
  await page.waitForFunction(
    () => !document.querySelector('#transcript .line.s0.pending'),
    null, { timeout: 5_000, polling: 100 });
}

export default async function run({ page, log, mock }) {
  await page.clock.install();
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await transcriptHas(page, SEED, 5_000);
  await waitForDrawerQuiet(page);
  await page.evaluate(() => import('/build/backend.mjs').then((m) => { window.__backend = m; }));

  await expectLiveReply(page, 'baseline-1', 'baseline');
  log('baseline send renders live ✓');

  // ── answered: hard-closed EventSource, recovery only via health poll ──
  mock.setStreamOnlyOutage(true);
  await isConnected(page, false);
  mock.restartStreamServer();           // new process: ids restart, ring empty
  mock.setStreamOnlyOutage(false);
  // Only the 30 s health poll can notice the server is back (no
  // visibility/online event: the page never left the foreground).
  await page.clock.fastForward(31_000);
  await isConnected(page, true);
  log('answered-window: health poll saw the server back');
  await expectLiveReply(page, 'after-answered-window', 'answered-5xx window: EventSource CLOSED and never reopened');
  log('answered: reply rendered live after restart ✓');

  // ── long-down: outage outlasts the whole reopen ladder ──
  // Every reopen attempt is answered 503 and re-closes the channel; the
  // client must keep trying (bounded-forever ladder), not give up.
  mock.setStreamOnlyOutage(true);
  await isConnected(page, false);
  mock.restartStreamServer();
  for (let i = 0; i < 8; i++) {          // > 6 rungs: past the ladder's cap
    await page.clock.fastForward(31_000);
    await page.waitForTimeout(150);      // let the attempt hit the 503
  }
  mock.setStreamOnlyOutage(false);
  await page.clock.fastForward(31_000);
  await isConnected(page, true);
  await expectLiveReply(page, 'after-long-down', 'outage longer than the reopen ladder: client gave up');
  log('long-down: reply rendered live after an outage past the ladder ✓');

  // ── refused: native retry loop reattaches to a process with reset ids ──
  mock.setStreamRefused(true);
  mock.restartStreamServer();
  await page.waitForTimeout(1_500);     // many retry:200 cycles — longer than any replay window
  mock.setStreamRefused(false);
  await page.waitForTimeout(1_000);     // let native retry reattach
  await expectLiveReply(page, 'after-refused-window', 'refused window: reattached channel mis-cursored');
  log('refused: reply rendered live after restart ✓');

  // ── ahead: new process's ids OVERTAKE the client's old cursor ──
  // The reply is the first thing the new process says (ids 1-2); by the
  // time the page reattaches the counter is past the page's old cursor,
  // so a cursor-only replay (id > old cursor) silently skips it and no
  // replay_gap is signalled.
  // Let the previous turn's debounced post-final durable refresh land
  // first: it refetches the transcript and would rescue the page by
  // accident (the mock persists every pushed reply).
  await page.waitForTimeout(3_000);
  mock.setAutoReplyEnabled(false);
  mock.setStreamRefused(true);
  mock.restartStreamServer();
  mock.pushReply(CHAT, 'ahead-answer');
  for (let i = 0; i < 40; i++) mock.pushReply('mock-filler-chat', `filler-${i}`);
  await page.waitForTimeout(1_000);
  mock.setStreamRefused(false);
  await transcriptHas(page, 'ahead-answer', 8_000).catch(() => {
    assert(false, 'BUG (id reset): a reply sent by the new process while the page was reattaching was skipped — the old cursor filtered it out of the replay and no gap was signalled');
  });
  log('ahead: reply under a lower id than the old cursor landed ✓');
  mock.setAutoReplyEnabled(true);

  // ── midturn: restart while a turn is in flight ──
  mock.setAutoReplyEnabled(false);
  await send(page, 'midturn-q');
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('#transcript .line.s0')).some((e) => (e.textContent || '').includes('midturn-q')),
    null, { timeout: 5_000, polling: 100 });
  mock.setStreamOnlyOutage(true);
  await isConnected(page, false);
  mock.restartStreamServer();
  // The new process produces the reply while the page is disconnected.
  mock.pushReply(CHAT, "midturn-answer");
  mock.setStreamOnlyOutage(false);
  await page.clock.fastForward(31_000);
  await transcriptHas(page, 'midturn-answer', 8_000);
  log('midturn: reply produced while disconnected landed ✓');
}
