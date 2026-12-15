// Select-to-quote: selecting text in a transcript bubble floats a "Quote"
// button; pressing it inserts the passage as `> ` markdown lines AT THE
// CARET, caret parked below for the reply — so quotes and replies interleave
// in order in one message (restored 2026-12-15 after the 12-14 strip of
// quote blocks above the box broke exactly that). Quote lines, inserted or
// typed by hand, are drawn as quotes inside the box (composerQuotes.ts): a
// view behind the textarea, which stays plain markdown.
//
// Drives:
//   1. type → quote → reply → quote → reply: the value interleaves in that
//      order, and the view draws the quote lines as quotes;
//   2. a hand-typed `> line` is a quote too, and the next line after
//      Shift+Enter is NOT continued with `>`;
//   3. the draft (quotes and all) survives a chat switch and is drawn as
//      quotes again on return;
//   4. Enter sends the whole thing in order; the box empties, quote mode off;
//   5. a quote lands at the caret mid-text with blank-line padding, and
//      between paragraphs reuses the existing blank line.

import { waitForReady, openSidebar, clickRow, assert, pollUntil } from './lib.mjs';

export const NAME = 'select-to-quote';
export const DESCRIPTION = 'transcript selection → Quote → `> ` lines at the caret; quotes and replies interleave; > lines drawn as quotes in the box';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT_ID = 'mock-chat-select-to-quote';
const OTHER_ID = 'mock-chat-select-to-quote-other';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT_ID, {
    title: 'Select to quote test',
    messages: [
      { role: 'assistant',
        content: 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs.',
        parley_id: 'amsg_select_seed',
        timestamp: Date.now() / 1000 - 60 },
    ],
    lastActiveAt: Date.now() - 1000,
  });
  mock.addChat(OTHER_ID, {
    title: 'Select to quote other',
    messages: [
      { role: 'assistant', content: 'STQ-OTHER-SEED', parley_id: 'amsg_select_other', timestamp: Date.now() / 1000 - 120 },
    ],
    lastActiveAt: Date.now() - 5000,
  });
}

// Click into the bubble first (the composer blurs, as it does when a person
// goes to select there), then select `count` characters from `start` in the
// seed bubble's text and fire the mouseup selectToQuote listens for.
async function selectInBubble(page, start, count) {
  await page.locator('#transcript .line.agent .text').first().click({ position: { x: 2, y: 2 } });
  return await page.evaluate(({ start, count }) => {
    const span = document.querySelector('#transcript .line.agent .text');
    if (!span) throw new Error('seed bubble .text span not found');
    const node = document.createTreeWalker(span, NodeFilter.SHOW_TEXT).nextNode();
    if (!node) throw new Error('no text node in bubble');
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, Math.min(start + count, node.textContent.length));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return sel.toString();
  }, { start, count });
}

async function pressQuoteFab(page) {
  await page.waitForFunction(() => {
    const fab = document.querySelector('.quote-fab');
    return fab && fab.style.display !== 'none';
  }, null, { timeout: 3_000, polling: 50 });
  await page.evaluate(() => {
    const fab = document.querySelector('.quote-fab');
    fab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
  });
}

const value = (page) => page.inputValue('#composer-input');

/** What the glyph view draws: one entry per line, quote lines as
 *  {q: text-after-marker}. */
const drawnLines = (page) => page.evaluate(() => {
  const v = document.querySelector('.composer-quote-view:not(.composer-quote-bars)');
  return [...v.childNodes].filter((n) => n.nodeType === 1).map((n) => (n.classList.contains('cq-quote')
    ? { q: n.textContent.slice(n.querySelector('.cq-mark').textContent.length) }
    : n.textContent));
});

async function settleAt(page, marker) {
  await page.waitForFunction((m) => (document.getElementById('transcript')?.textContent || '').includes(m),
    marker, { timeout: 5_000, polling: 50 });
}

export default async function run({ page, log }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT_ID);
  await settleAt(page, 'quick brown fox');

  // 1. type → quote → reply → quote → reply.
  await page.click('#composer-input');
  await page.keyboard.type('intro');
  assert(await selectInBubble(page, 4, 15) === 'quick brown fox', 'first selection');
  await pressQuoteFab(page);
  await pollUntil(page, () => document.getElementById('composer-input').value.includes('> quick brown fox'), null,
    { timeout: 3_000, label: 'the first quote never reached the text box' });
  assert(await value(page) === 'intro\n\n> quick brown fox\n\n', `after quote 1: ${JSON.stringify(await value(page))}`);
  const focused = await page.evaluate(() => document.activeElement?.id === 'composer-input');
  assert(focused, 'composer should be focused after quoting');
  await page.keyboard.type('reply one');
  assert(await selectInBubble(page, 35, 8) === 'lazy dog', 'second selection');
  await pressQuoteFab(page);
  await pollUntil(page, () => document.getElementById('composer-input').value.includes('> lazy dog'), null,
    { timeout: 3_000, label: 'the second quote never reached the text box' });
  await page.keyboard.type('reply two');
  const interleaved = 'intro\n\n> quick brown fox\n\nreply one\n\n> lazy dog\n\nreply two';
  assert(await value(page) === interleaved, `interleaving order: ${JSON.stringify(await value(page))}`);
  log('type → quote → reply → quote → reply lands in that order ✓');

  await pollUntil(page, () => document.querySelector('.composer-field')?.classList.contains('has-quotes'), null,
    { timeout: 3_000, label: 'quote lines in the text did not switch the box to quote drawing' });
  await pollUntil(page, (want) => {
    const v = document.querySelector('.composer-quote-view:not(.composer-quote-bars)');
    return v && v.textContent === want;
  }, interleaved, { timeout: 3_000, label: 'the view does not draw the same text as the textarea' });
  const drawn = await drawnLines(page);
  assert(JSON.stringify(drawn) === JSON.stringify(['intro', '', { q: 'quick brown fox' }, '', 'reply one', '', { q: 'lazy dog' }, '', 'reply two']),
    `view lines: ${JSON.stringify(drawn)}`);
  const look = await page.evaluate(() => {
    const ta = document.getElementById('composer-input');
    const q = document.querySelector('.composer-quote-view:not(.composer-quote-bars) .cq-quote');
    const plain = document.querySelector('.composer-quote-view:not(.composer-quote-bars) > span:not(.cq-quote)');
    const bar = getComputedStyle(document.querySelector('.composer-quote-bars .cq-quote')).boxShadow;
    return { taColor: getComputedStyle(ta).color, q: getComputedStyle(q).color, plain: getComputedStyle(plain).color,
      mark: getComputedStyle(q.querySelector('.cq-mark')).color, bar };
  });
  assert(/rgba\(0, 0, 0, 0\)|transparent/.test(look.taColor), `textarea glyphs should be transparent in quote mode: ${look.taColor}`);
  assert(look.q !== look.plain, `quote text should be muted (quote ${look.q} vs plain ${look.plain})`);
  assert(/rgba\(0, 0, 0, 0\)|transparent/.test(look.mark), `the > marker should not be drawn: ${look.mark}`);
  assert(look.bar && look.bar !== 'none', `quote line should carry a bar: ${look.bar}`);
  log('quote lines drawn muted with a bar, markers hidden, rest plain ✓');

  // 2. A hand-typed quote line; Shift+Enter after it does not continue it.
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('> typed by hand');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('after');
  const typed = interleaved + '\n> typed by hand\nafter';
  assert(await value(page) === typed, `hand-typed quote / no continuation: ${JSON.stringify(await value(page))}`);
  await pollUntil(page, () => {
    const v = document.querySelector('.composer-quote-view:not(.composer-quote-bars)');
    const spans = [...v.children];
    const last2 = spans.slice(-2);
    return last2.length === 2 && last2[0].classList.contains('cq-quote') && !last2[1].classList.contains('cq-quote')
      && last2[1].textContent === 'after';
  }, null, { timeout: 3_000, label: 'the hand-typed > line is not drawn as a quote (or the next line is)' });
  log('hand-typed > line is a quote; the next line is plain ✓');

  // 3. The draft round-trips a chat switch and is drawn as quotes again.
  await clickRow(page, OTHER_ID);
  await settleAt(page, 'STQ-OTHER-SEED');
  assert(await value(page) === '', `other chat's composer should be empty: ${JSON.stringify(await value(page))}`);
  await pollUntil(page, () => !document.querySelector('.composer-field').classList.contains('has-quotes'), null,
    { timeout: 3_000, label: 'quote drawing stayed on in a chat with no quotes' });
  await clickRow(page, CHAT_ID);
  await settleAt(page, 'quick brown fox');
  await pollUntil(page, (want) => document.getElementById('composer-input').value === want, typed,
    { timeout: 5_000, label: 'the quoted draft did not come back on return' });
  await pollUntil(page, (want) => document.querySelector('.composer-field').classList.contains('has-quotes')
    && document.querySelector('.composer-quote-view:not(.composer-quote-bars)').textContent === want, typed,
  { timeout: 3_000, label: 'the restored draft is not drawn as quotes' });
  log('draft with quotes survives a chat switch and redraws ✓');

  // 4. Send: one message, in order; the box empties and quote drawing ends.
  await page.focus('#composer-input');
  await page.keyboard.press('Enter');
  await pollUntil(page, () => {
    const t = document.getElementById('transcript')?.textContent || '';
    return t.includes('reply two') && t.includes('typed by hand');
  }, null, { timeout: 5_000, label: 'the message was not sent' });
  const sent = await page.evaluate(() => {
    const users = [...document.querySelectorAll('#transcript .line.s0, #transcript .line.user')];
    return users.length ? users[users.length - 1].textContent : '';
  });
  const order = ['intro', 'quick brown fox', 'reply one', 'lazy dog', 'reply two', 'typed by hand', 'after'].map((s) => sent.indexOf(s));
  assert(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])), `sent bubble out of order: ${JSON.stringify(sent)} ${order}`);
  assert(await value(page) === '', 'composer empty after send');
  await pollUntil(page, () => !document.querySelector('.composer-field').classList.contains('has-quotes')
    && [...document.querySelectorAll('.composer-quote-view')].every((v) => v.childNodes.length === 0), null,
  { timeout: 3_000, label: 'quote drawing did not end with the send' });
  log('send carries quotes and replies in order; box empties, drawing off ✓');
  // The mock echoes the message back and the transcript follows it down; a
  // transcript scroll hides the Quote button, so let that settle before
  // selecting again.
  await pollUntil(page, () => (document.getElementById('transcript')?.textContent || '').includes('[mock] echo'), null,
    { timeout: 5_000, label: 'the mock reply never arrived' });
  await pollUntil(page, async () => {
    const t = document.getElementById('transcript');
    const a = t.scrollTop;
    await new Promise((r) => setTimeout(r, 400));
    return t.scrollTop === a;
  }, null, { timeout: 5_000, label: 'the transcript never stopped scrolling' });

  // 5a. Caret parked mid-text → the quote lands there, padded, caret below.
  await page.evaluate(() => {
    const el = document.getElementById('composer-input');
    el.value = 'before after';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    el.setSelectionRange(7, 7); // between "before " and "after"
    el.blur();
  });
  assert(await selectInBubble(page, 35, 8) === 'lazy dog', 'third selection');
  await pressQuoteFab(page);
  await pollUntil(page, () => document.getElementById('composer-input').value.includes('> lazy dog'), null,
    { timeout: 3_000, label: 'mid-text quote never landed' });
  const mid = await page.evaluate(() => {
    const el = document.getElementById('composer-input');
    return { value: el.value, ss: el.selectionStart, se: el.selectionEnd };
  });
  assert(mid.value === 'before \n\n> lazy dog\n\nafter', `quote should land at the caret with blank-line padding: ${JSON.stringify(mid.value)}`);
  const want = mid.value.indexOf('after', 8);
  assert(mid.ss === want && mid.se === want, `caret should sit after the block (want ${want}, got ${mid.ss}..${mid.se})`);
  log('quote inserted at the caret with padding, caret parked below ✓');

  // 5b. Between paragraphs: the existing blank line is reused.
  await page.evaluate(() => {
    const el = document.getElementById('composer-input');
    el.value = 'para1\n\npara2';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.focus();
    el.setSelectionRange(5, 5);
    el.blur();
  });
  assert(await selectInBubble(page, 16, 3) === 'fox', 'fourth selection');
  await pressQuoteFab(page);
  await pollUntil(page, () => document.getElementById('composer-input').value.includes('> fox'), null,
    { timeout: 3_000, label: 'between-paragraph quote never landed' });
  const para = await page.evaluate(() => {
    const el = document.getElementById('composer-input');
    return { value: el.value, ss: el.selectionStart };
  });
  assert(para.value === 'para1\n\n> fox\n\npara2', `single blank lines around the quote: ${JSON.stringify(para.value)}`);
  assert(para.ss === para.value.indexOf('para2'), `caret should sit before "para2" (got ${para.ss})`);
  log('between-paragraph insertion reuses blank lines ✓');
}
