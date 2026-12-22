// A turn Parley itself sent the agent (origin "parley": the meeting hand-off)
// shows as a quiet collapsed line "Transcript sent to the agent for summary",
// not as the user's own bubble; opening it shows the full instruction
// (2026-12-15). A normal user turn in the same chat is still a bubble.

import { waitForReady, openSidebar, clickRow, pollUntil, assert } from './lib.mjs';

export const NAME = 'parley-origin-note';
export const DESCRIPTION = 'Parley-origin user turns render as a collapsed Parley note, not a user bubble';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'mock-parley-origin';
const HANDOFF = '📼 Recording "Meeting 2026-12-15" finished (3:24, 5 segments). Transcript: /x/transcript.md\n\nIngest it now following the meeting-transcript-ingest skill if available.';

export function MOCK_SETUP(mock) {
  const t0 = Date.now() / 1000 - 120;
  mock.addChat(CHAT, {
    title: 'Origin note',
    messages: [
      { role: 'user', content: 'my own words ORIG-SEED', parley_id: 'umsg_orig_1', timestamp: t0 },
      { role: 'user', content: HANDOFF, parley_id: 'umsg_orig_2', origin: 'parley', timestamp: t0 + 30 },
      { role: 'assistant', content: 'Here is the summary.', parley_id: 'msg_orig_3', timestamp: t0 + 40 },
      { role: 'user', content: '[ASYNC DELEGATION BATCH COMPLETE — deleg_x]\nA background fan-out finished.', origin: 'hermes',
        display_text: '3 background tasks finished', timestamp: t0 + 50 },
    ],
    lastActiveAt: Date.now() - 1000,
  });
}

export default async function run({ page, log }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, () => !!document.querySelector('#transcript .line.parley-note'), null,
    { timeout: 8_000, label: 'the Parley note did not render' });
  const state = await page.evaluate(() => {
    const note = document.querySelector('#transcript .line.parley-note');
    const bubbles = [...document.querySelectorAll('#transcript .line.s0')].map((e) => e.textContent || '');
    return {
      summary: note?.querySelector('summary')?.textContent || '',
      open: note?.querySelector('details')?.open,
      bubbleHasHandoff: bubbles.some((t) => t.includes('Recording "Meeting')),
      ownBubble: bubbles.some((t) => t.includes('ORIG-SEED')),
    };
  });
  assert(/^Transcript sent to the agent for summary$/.test(state.summary), `summary: ${JSON.stringify(state.summary)}`);
  assert(state.open === false, 'collapsed by default');
  assert(!state.bubbleHasHandoff, 'the hand-off must not be a user bubble');
  assert(state.ownBubble, 'the user\'s own turn is still a bubble');
  await page.click('#transcript .line.parley-note summary');
  await pollUntil(page, () => (document.querySelector('#transcript .line.parley-note .parley-note-body')?.getBoundingClientRect().height || 0) > 0,
    null, { timeout: 3_000, label: 'opening the note did not show the instruction' });
  const events = await page.evaluate(() => [...document.querySelectorAll('#transcript .line.parley-note summary')].map((s) => s.textContent));
  assert(events.includes('3 background tasks finished'), `hermes event line: ${JSON.stringify(events)}`);
  log('Parley note collapsed, opens to the full instruction; hermes event shown with its own label; own turn still a bubble ✓');
}
