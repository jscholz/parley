// Select-to-quote: selecting text in a transcript bubble floats a "Quote"
// button; pressing it puts the passage in a quote block ABOVE the text box
// (2026-12-14, as Claude does) and the reply is typed below; on send the
// quotes become `> ` lines ahead of the reply.
//
// Drives: select → Quote → a block appears (the text box stays empty);
// a second quote adds a second block; × removes one; Enter sends one
// message whose text is the remaining quote as `> …` then the reply; the
// blocks are gone after the send.

import { waitForReady, openSidebar, clickRow, assert, pollUntil } from './lib.mjs';
export const NAME = 'select-to-quote';
export const DESCRIPTION = 'transcript selection → Quote → quote block above the composer; blocks accumulate and can be removed; sending prefixes them as > lines';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT_ID = 'mock-chat-select-to-quote';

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
}

// Select `count` characters starting at `start` within the first text node
// of the seed bubble's .text span, then fire the mouseup that selectToQuote
// listens for. Returns the selected substring.
async function selectInBubble(page, start, count) {
  return await page.evaluate(({ start, count }) => {
    const span = document.querySelector('#transcript .line.agent .text');
    if (!span) throw new Error('seed bubble .text span not found');
    // Find the first text node holding the content.
    const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
    const node = walker.nextNode();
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

export default async function run({ page, log }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT_ID);
  await page.waitForFunction(
    () => /quick brown fox/.test(document.getElementById('transcript')?.textContent || ''),
    null, { timeout: 4_000, polling: 50 },
  );
  const blocks = () => page.evaluate(() => [...document.querySelectorAll('#composer-quotes .composer-quote-text')].map((e) => e.textContent));

  const first = await selectInBubble(page, 4, 15);
  assert(first === 'quick brown fox', `unexpected first selection: "${first}"`);
  await pressQuoteFab(page);
  await pollUntil(page, () => document.querySelectorAll('#composer-quotes .composer-quote').length === 1, null,
    { timeout: 3_000, label: 'the first quote block did not appear' });
  assert((await page.inputValue('#composer-input')) === '', 'the quote must not be typed into the text box');
  log('quote shown as a block above the text box ✓');

  const second = await selectInBubble(page, 35, 8);
  assert(second === 'lazy dog', `unexpected second selection: "${second}"`);
  await pressQuoteFab(page);
  await pollUntil(page, () => document.querySelectorAll('#composer-quotes .composer-quote').length === 2, null,
    { timeout: 3_000, label: 'the second quote block did not appear' });
  assert(JSON.stringify(await blocks()) === JSON.stringify(['quick brown fox', 'lazy dog']), `blocks: ${JSON.stringify(await blocks())}`);

  await page.click('#composer-quotes .composer-quote:nth-child(2) .composer-quote-remove');
  await pollUntil(page, () => document.querySelectorAll('#composer-quotes .composer-quote').length === 1, null,
    { timeout: 3_000, label: '× did not remove the quote' });
  log('blocks accumulate and × removes one ✓');

  await page.fill('#composer-input', 'my reply');
  await page.focus('#composer-input');
  await page.keyboard.press('Enter');
  await pollUntil(page, () => {
    const t = document.getElementById('transcript')?.textContent || '';
    return t.includes('quick brown fox') && t.includes('my reply') && document.querySelectorAll('#composer-quotes .composer-quote').length === 0;
  }, null, { timeout: 5_000, label: 'send did not carry the quote and clear the blocks' });
  // The user's own lines are `.line.s0` (speaker 0) in this renderer; read the last one.
  const sent = await page.evaluate(() => {
    const users = [...document.querySelectorAll('#transcript .line.s0, #transcript .line.user')];
    return users.length ? users[users.length - 1].textContent : '';
  });
  assert(/quick brown fox/.test(sent) && /my reply/.test(sent), `sent bubble: ${JSON.stringify(sent)}`);
  assert(!/lazy dog/.test(sent), 'the removed quote must not be sent');
  assert((await page.inputValue('#composer-input')) === '', 'composer empty after send');
  log('send carries the quote then the reply, and clears the blocks ✓');
}
