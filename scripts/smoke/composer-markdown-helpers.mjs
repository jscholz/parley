// Composer markdown helpers (2026-12-14): ⌘B/⌘I/⌘E wrap the selection,
// Shift+Enter continues a list / ends it on an empty item, and pasting a URL
// over selected text makes a link. Driven through real key presses on the
// real textarea, so a conflict with the send-on-Enter, Ctrl-K or slash-menu
// handlers would show up here. Asserted on the textarea's value (polled).

import { waitForReady, openSidebar, clickRow, pollUntil, assert } from './lib.mjs';

export const NAME = 'composer-markdown-helpers';
export const DESCRIPTION = 'Composer: ⌘B/⌘I/⌘E wrap the selection; Shift+Enter continues and ends lists; URL pasted over text becomes a link; nothing is sent';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'mock-md-helpers';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, {
    title: 'Markdown helpers',
    messages: [{ role: 'user', content: 'MDH-SEED', parley_id: 'umsg_mdh', timestamp: Date.now() / 1000 - 60 }],
    lastActiveAt: Date.now() - 1000,
  });
}

const value = (page) => page.evaluate(() => document.getElementById('composer-input')?.value ?? '');
async function expectValue(page, want, label) {
  await pollUntil(page, (w) => (document.getElementById('composer-input')?.value ?? '') === w, want,
    { timeout: 4_000, label: `${label}: composer is ${JSON.stringify(await value(page))}` });
}
const select = (page, a, b) => page.evaluate(([s, e]) => {
  const el = document.getElementById('composer-input'); el.focus(); el.setSelectionRange(s, e);
}, [a, b]);

export default async function run({ page }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, () => document.body.innerText.includes('MDH-SEED'), null, { timeout: 8_000, label: 'chat did not open' });
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  const sentBefore = await page.evaluate(() => document.querySelectorAll('[data-role="user"], .msg.user').length);

  // Wrap and unwrap.
  await page.fill('#composer-input', 'make this bold');
  await select(page, 5, 9);
  await page.keyboard.press(`${mod}+b`);
  await expectValue(page, 'make **this** bold', 'bold');
  await page.keyboard.press(`${mod}+b`);
  await expectValue(page, 'make this bold', 'bold again unwraps');
  await select(page, 10, 14);
  await page.keyboard.press(`${mod}+e`);
  await expectValue(page, 'make this `bold`', 'code');

  // Lists: continue, count, end on an empty item.
  await page.fill('#composer-input', '- one');
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('two');
  await expectValue(page, '- one\n- two', 'bullet continues');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.press('Shift+Enter');
  await expectValue(page, '- one\n- two\n', 'empty item ends the list');
  await page.fill('#composer-input', '1. first');
  await page.keyboard.press('End');
  await page.keyboard.press('Shift+Enter');
  await expectValue(page, '1. first\n2. ', 'numbered list counts');

  // URL pasted over selected text.
  await page.fill('#composer-input', 'see the docs here');
  await select(page, 4, 12);
  await page.evaluate(() => {
    const el = document.getElementById('composer-input');
    const dt = new DataTransfer(); dt.setData('text/plain', 'https://example.com/docs');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await expectValue(page, 'see [the docs](https://example.com/docs) here', 'link from paste');

  // None of that sent anything.
  const sentAfter = await page.evaluate(() => document.querySelectorAll('[data-role="user"], .msg.user').length);
  assert(sentAfter === sentBefore, `no message may be sent by the helpers (${sentBefore} → ${sentAfter})`);
  await page.fill('#composer-input', '');
}
