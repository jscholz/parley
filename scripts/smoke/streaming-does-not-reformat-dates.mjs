// Regression guard for the composer typing lag (field 2026-11-29, his Mac).
//
// Every store notify reconciles every rendered row, and every row's
// timestamp used to call `toLocaleDateString(undefined, opts)` — which
// builds a fresh Intl.DateTimeFormat per call (~60 µs in Chrome). A reply
// streams ~30 deltas a second, so a 150-row chat spent a third of the main
// thread formatting dates it had already formatted, and keystrokes queued
// behind it (profile: formatDate = 1288 of 1926 ms; keystroke-to-paint
// p90 112 ms → 56 ms after the fix).
//
// The invariant: streaming a reply must not construct date formatters or
// re-run locale date formatting in proportion to rows × deltas. Rows whose
// timestamp is unchanged are skipped; the formatter is built once.
//
// Test plan (mocked):
//   1. Open a chat with 60 messages (two days, so two date strings exist).
//   2. Count Intl.DateTimeFormat constructions and toLocaleDateString /
//      toLocaleString calls from here on.
//   3. Stream 40 reply_delta envelopes + reply_final for a new reply.
//   4. Assert the counts stay tiny (a few for the ONE new row), nowhere
//      near rows × deltas (60 × 40 = 2400 before the fix).

import { waitForReady, openSidebar, clickRow, assert, pollUntil } from './lib.mjs';

export const NAME = 'streaming-does-not-reformat-dates';
export const DESCRIPTION = 'Streaming a reply does not re-run locale date formatting for every rendered row on every delta';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'mock-chat-stream-dates';
const ROWS = 60;
const DELTAS = 40;
const MSG_ID = `msg_stream_${Math.random().toString(36).slice(2, 8)}`;

export function MOCK_SETUP(mock) {
  const now = Date.now() / 1000;
  const messages = [];
  for (let i = 0; i < ROWS; i++) {
    const role = i % 2 === 0 ? 'user' : 'assistant';
    messages.push({
      role, content: `${role} row ${i} — enough text to be a real bubble.`,
      parley_id: `${role === 'user' ? 'umsg' : 'msg'}_dates_${i}`,
      // first half yesterday, second half today
      timestamp: now - (i < ROWS / 2 ? 86400 : 600) + i,
    });
  }
  mock.addChat(CHAT, { title: 'Streaming date-format guard', source: 'parley', messages, lastActiveAt: Date.now() - 1000 });
  mock.setAutoReplyEnabled(false);
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, (n) => document.querySelectorAll('#transcript .line').length >= n, ROWS, { label: 'transcript rendered' });

  await page.evaluate(() => {
    const c = (window.__dateWork = { formatters: 0, localeDate: 0, localeString: 0 });
    const Orig = Intl.DateTimeFormat;
    Intl.DateTimeFormat = new Proxy(Orig, {
      construct(t, args, nt) { c.formatters++; return Reflect.construct(t, args, nt); },
      apply(t, self, args) { c.formatters++; return Reflect.apply(t, self, args); },
    });
    const d = Date.prototype.toLocaleDateString; Date.prototype.toLocaleDateString = function (...a) { c.localeDate++; return d.apply(this, a); };
    const s = Date.prototype.toLocaleString; Date.prototype.toLocaleString = function (...a) { c.localeString++; return s.apply(this, a); };
  });

  for (let i = 0; i < DELTAS; i++) {
    const delta = `chunk ${i} of the streamed reply. `;
    mock.pushEnvelope({ type: 'reply_delta', chat_id: CHAT, message_id: MSG_ID, text: delta });
    await page.waitForTimeout(15);
  }
  mock.pushEnvelope({ type: 'reply_final', chat_id: CHAT, message_id: MSG_ID });
  await pollUntil(page, (needle) => [...document.querySelectorAll('#transcript .line.agent')].some((el) => el.textContent.includes(needle)), `chunk ${DELTAS - 1} of`, { label: 'streamed reply rendered' });

  const work = await page.evaluate(() => window.__dateWork);
  log(`date work while streaming ${DELTAS} deltas over ${ROWS} rows: ${JSON.stringify(work)}`);
  // Budget: the one new row may format its date/tooltip a handful of times
  // as it is created and finalised. Before the fix: ≥ ROWS × DELTAS.
  const budget = ROWS;   // generous, and still 40× below the regression
  assert(work.localeDate + work.formatters <= budget,
    `streaming re-ran locale date formatting ${work.localeDate + work.formatters} times (budget ${budget}; ${ROWS * DELTAS} = one per row per delta)`);
  assert(work.localeString <= budget,
    `streaming re-built ${work.localeString} tooltip date strings (budget ${budget})`);
  log('streaming leaves already-stamped rows alone ✓');
}
