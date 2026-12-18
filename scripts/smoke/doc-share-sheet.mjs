// Document ⋯ › Share opens the OS share sheet with the document (field
// 2026-12-16, desktop: "Share does nothing"). Chrome's Web Share file
// allowlist takes text/plain but not text/markdown, so a markdown document
// went to canShare({files}) → false, then to a text share that could throw
// with only a log line to show for it.
//
//   S1  no navigator.share → no Share item (Download covers it)
//   S2  .md refused, .txt accepted → ONE share call with the .txt file
//   S3  the sheet fails (NotAllowedError) → a visible toast, not silence
//   S4  the user closes the sheet (AbortError) → no toast
//
// navigator.share / canShare are stubbed per page (headless Chromium has
// none); the stub records every call.
import { waitForReady, pollUntil, assert } from './lib.mjs';

export const NAME = 'doc-share-sheet';
export const DESCRIPTION = 'Doc ⋯ Share: hidden without navigator.share; markdown goes as a .txt file when .md is refused; failures copy the document and say so in a toast, a cancelled sheet does not';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:doc-share';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'Doc share', messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_ds', timestamp: Date.now() / 1000 - 60 }], lastActiveAt: Date.now() });
}

async function openMenu(page) {
  await page.evaluate(() => document.querySelector('.doc-drawer-menu:not([hidden])') && document.body.click());
  await page.click('#doc-drawer-body .doc-drawer-more');
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .doc-drawer-menu:not([hidden])'), null, { timeout: 2_000, label: 'the ⋯ menu did not open' });
  return page.evaluate(() => Array.from(document.querySelectorAll('#doc-drawer-body .doc-drawer-menu:not([hidden]) .doc-drawer-menu-item')).map((b) => b.dataset.action));
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title: 'Contractor note', content: '# Note\n\nHi Dana,', format: 'markdown', path: '/w/contractor-note.md' });
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .doc-drawer-more'), null, { timeout: 5_000, label: 'the document did not open' });
  for (let i = 0; i < 3; i++) {
    const on = await page.evaluate(() => { const r = document.querySelector('#doc-drawer-body .doc-drawer-more')?.getBoundingClientRect(); return !!r && r.width > 0 && r.right <= innerWidth; });
    if (on) break;
    await page.evaluate(() => [...document.querySelectorAll('#doc-rail-tabs .doc-rail-tab')].pop()?.click());
    await page.waitForTimeout(400);
  }

  // ── S1 ──
  const hasShareApi = await page.evaluate(() => typeof navigator.share === 'function');
  if (!hasShareApi) {
    const items = await openMenu(page);
    assert(!items.includes('share'), `S1: no navigator.share → no Share item, got ${JSON.stringify(items)}`);
    assert(items.includes('download'), 'S1: Download stays');
    await page.keyboard.press('Escape');
    log('S1 no share API → Share hidden, Download kept ✓');
  }

  // Install the stub; the menu is rebuilt on the next render, so re-push.
  const install = (mode) => page.evaluate((m) => {
    window.__shares = [];
    // Chrome-like (2026-12-18): canShare does NOT look at the file type; the
    // share itself refuses anything off the allowlist (.md / text/markdown).
    navigator.canShare = () => true;
    navigator.share = (d) => {
      window.__shares.push({ files: (d.files || []).map((f) => `${f.name}|${f.type}`), text: d.text || null });
      const off = (d.files || []).some((f) => !/\.(txt|text|html?)$/i.test(f.name) || !/^text\/(plain|html)$/.test(f.type));
      if (off) { const e = new Error('Permission denied'); e.name = 'NotAllowedError'; return Promise.reject(e); }
      if (m === 'ok') return Promise.resolve();
      const e = new Error(m); e.name = m; return Promise.reject(e);
    };
  }, mode);
  await install('ok');
  mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title: 'Contractor note', content: '# Note\n\nHi Dana, again', format: 'markdown', path: '/w/contractor-note.md' });
  await page.waitForTimeout(500);

  // ── S2 ──
  let items = await openMenu(page);
  assert(items.includes('share'), `S2: with navigator.share the menu offers Share, got ${JSON.stringify(items)}`);
  await page.click('#doc-drawer-body .doc-drawer-menu-item[data-action="share"]');
  await pollUntil(page, () => (window.__shares || []).length > 0, null, { timeout: 2_000, label: 'S2: Share made no share call' });
  const s2 = await page.evaluate(() => window.__shares);
  assert(s2.length === 1 && s2[0].files.length === 1 && s2[0].files[0] === 'contractor-note.txt|text/plain', `S2: one share call carrying contractor-note.txt (text/plain), got ${JSON.stringify(s2)}`);
  log(`S2 shared ${s2[0].files[0]} in one call ✓`);

  // ── S3 ──
  await install('NotAllowedError');
  // 2026-12-18: a failed sheet falls back to the clipboard (stubbed here —
  // the sandbox browser has no clipboard permission).
  await page.evaluate(() => {
    window.__copied = null;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (t) => { window.__copied = t; return Promise.resolve(); } } });
  });
  items = await openMenu(page);
  await page.click('#doc-drawer-body .doc-drawer-menu-item[data-action="share"]');
  await pollUntil(page, () => { const t = document.getElementById('app-toast'); return !!t && t.classList.contains('visible') && /share sheet/i.test(t.textContent || ''); }, null, { timeout: 3_000, label: 'S3: a failed share must say so in a toast' });
  const s3 = await page.evaluate(() => ({ copied: window.__copied, toast: document.getElementById('app-toast')?.textContent || '' }));
  assert(s3.copied === '# Note\n\nHi Dana, again' && /copied/i.test(s3.toast), `S3: the document goes to the clipboard and the toast says so, got ${JSON.stringify(s3)}`);
  log('S3 failure → copied to clipboard + toast ✓');

  // ── S4 ──
  await page.evaluate(() => document.getElementById('app-toast')?.classList.remove('visible'));
  await install('AbortError');
  items = await openMenu(page);
  await page.click('#doc-drawer-body .doc-drawer-menu-item[data-action="share"]');
  await page.waitForTimeout(600);
  const toastShown = await page.evaluate(() => { const t = document.getElementById('app-toast'); return !!t && t.classList.contains('visible') && /share sheet/i.test(t.textContent || ''); });
  assert(!toastShown, 'S4: closing the share sheet is not an error');
  log('S4 cancelled sheet → no toast ✓');
}
