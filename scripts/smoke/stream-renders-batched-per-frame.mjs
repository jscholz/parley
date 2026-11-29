// A streaming reply must not run the transcript's reconcile pass once per
// store change. Before 2026-11-29 every reply_delta ran two or three passes
// immediately, ~30 chunks a second, on the thread the keyboard waits for.
// The screen paints once per frame, so everything after the first pass in a
// frame was invisible work. Stream chunks, status and typing pulses are now
// batched to one pass per animation frame (src/transcript/renderBatch.ts).
//
// The other half of the contract is what makes that safe: an UNBATCHED
// event (reply_final here) flushes whatever is pending before it runs,
// because its handler reads the finished bubble off the DOM (the text feeds
// speech playback). So the stream may paint up to a frame late, but nothing
// ever reads a stale screen.
//
//   A. A burst of 60 chunks costs a handful of passes, not 60+.
//   B. The bubble holds every chunk, and is finalised, after reply_final —
//      including when reply_final lands in the same breath as the last
//      chunk.

import { waitForReady, openSidebar, clickRow, assert, pollUntil } from './lib.mjs';

export const NAME = 'stream-renders-batched-per-frame';
export const DESCRIPTION = 'Stream chunks are rendered at most once per frame, and reply_final still sees and leaves a complete bubble';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'mock-stream-batch';
const CHUNKS = 60;
const MSG = `msg_batch_${Math.random().toString(36).slice(2, 8)}`;

export function MOCK_SETUP(mock) {
  const messages = [];
  for (let i = 0; i < 40; i++) messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `row ${i} with some text in it. `.repeat(6), message_id: `sb-${i}`, parley_id: `sb-${i}`, timestamp: Date.now() / 1000 - (40 - i) * 60 });
  mock.addChat(CHAT, { title: 'Stream batching', source: 'parley', messages, lastActiveAt: Date.now() - 60_000 });
  mock.setAutoReplyEnabled(false);
}

const passes = (page) => page.evaluate(async () => (await import('/build/transcript/index.mjs')).renderPassCount());

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await page.waitForSelector('#transcript .line[data-key="sb-39"]', { timeout: 8000 });
  await page.waitForTimeout(1200);

  const before = await passes(page);
  // Deltas are CUMULATIVE in this protocol (each carries the text so far).
  let soFar = '';
  for (let i = 0; i < CHUNKS; i++) { soFar += `chunk ${i} of the streamed reply. `; mock.pushEnvelope({ type: 'reply_delta', chat_id: CHAT, message_id: MSG, text: soFar }); }
  // reply_final in the same breath as the last chunk: it must flush first.
  mock.pushEnvelope({ type: 'reply_final', chat_id: CHAT, message_id: MSG });

  await pollUntil(page, (id) => { const el = document.querySelector(`#transcript [data-key="${id}"]`); return !!el && !el.classList.contains('streaming'); }, MSG,
    { label: 'the streamed reply never finalised' });
  const text = await page.evaluate((id) => document.querySelector(`#transcript [data-key="${id}"]`)?.textContent || '', MSG);
  for (const i of [0, 1, Math.floor(CHUNKS / 2), CHUNKS - 2, CHUNKS - 1]) {
    assert(text.includes(`chunk ${i} of the streamed reply.`), `finalised bubble is missing chunk ${i} (batching dropped or reordered it): …${text.slice(-120)}`);
  }
  log(`B ✓ finalised bubble holds all ${CHUNKS} chunks`);

  await page.waitForTimeout(300);   // any trailing frame
  const used = (await passes(page)) - before;
  log(`A: ${CHUNKS} chunks + final → ${used} render passes`);
  // One per frame while the burst arrives, plus the final's own. Before
  // batching this was ≥ 2 per chunk. Half the chunk count is a loose bound
  // that still fails loudly on a per-chunk regression.
  assert(used <= CHUNKS / 2, `stream chunks are being rendered per store change again: ${used} passes for ${CHUNKS} chunks (budget ${CHUNKS / 2})`);
  assert(used >= 1, 'nothing rendered at all');
  log('A ✓ stream chunks are batched to the frame');
}
