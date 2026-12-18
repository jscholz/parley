// A stray LOCAL chat row under a bare id (no `parley:`) must never be
// shown, reopened, or deleted through.
//
// 2026-12-18 (field): a document's "Chat" button opened Raise Materials
// under the agent store's bare uuid. The history read fine (reads strip the
// prefix); the next send went to the bare id, the client hydrated a local
// row for it, and — the server never lists a bare id — that row stayed in
// the sidebar as a "0 messages" twin of the real chat. Deleting the twin
// would have sent `DELETE /sessions/<bare>`, which the hermes plugin reads
// as `parley:<bare>`: a hard delete of the REAL chat (the 2026-05-03
// data-loss shape, see navigate-away-no-backend-delete.mjs).
//
//   S1  the bare row is not in the sidebar; the real chat is, once
//   S2  the bare row is gone from IndexedDB (not merely hidden)
//   S3  a bare active-chat pointer does not reopen the look-alike chat
//   (that a bare id never becomes a server DELETE: src/proxyClient.test.ts)

import { waitForReady, openSidebar, assert, pollUntil, send, clickRow } from './lib.mjs';

export const NAME = 'stray-bare-chat-row';
export const DESCRIPTION = 'A local chat row under a bare id (no parley:) is dropped from sidebar + IndexedDB, is not reopened on load, and the next send goes to the real chat';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const UUID = 'ae6435b5-0000-4000-8000-bareidtwin01';
const REAL = `parley:${UUID}`;
const OTHER = 'parley:188ebca3-0000-4000-8000-bareidother1';

export function MOCK_SETUP(mock) {
  mock.addChat(REAL, {
    title: 'Raise Materials', source: 'parley',
    messages: [
      { role: 'user', content: 'real-msg', timestamp: Date.now() / 1000 - 120 },
      { role: 'assistant', content: 'real-reply', timestamp: Date.now() / 1000 - 119 },
    ],
    lastActiveAt: Date.now() - 120_000,
  });
  mock.addChat(OTHER, {
    title: 'Other chat', source: 'parley',
    messages: [{ role: 'user', content: 'other-msg', timestamp: Date.now() / 1000 - 600 }],
    lastActiveAt: Date.now() - 600_000,
  });
}

/** The field state: a local row keyed by the bare uuid, and the active
 *  pointer naming it. */
async function seedStray(page, id) {
  await page.evaluate(async (bare) => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('parley-conversations', 2);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('conversations')) d.createObjectStore('conversations', { keyPath: 'chat_id' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'id' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['conversations', 'meta'], 'readwrite');
      tx.objectStore('conversations').put({ chat_id: bare, title: 'No. No. We That is pretty good', created_at: Date.now() - 3_000_000, last_message_at: Date.now() - 3_000_000 });
      tx.objectStore('meta').put({ id: 'active_chat_id', value: bare });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, id);
}

const localRows = (page) => page.evaluate(async () => {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open('parley-conversations', 2);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const rows = await new Promise((resolve, reject) => {
    const req = db.transaction('conversations', 'readonly').objectStore('conversations').getAllKeys();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  db.close();
  return rows;
});

export default async function run({ page, ctx, log }) {
  const deletes = [];
  const posts = [];
  await ctx.route('**/api/parley/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === 'DELETE' && /\/sessions\//.test(url.pathname)) {
      deletes.push(decodeURIComponent(url.pathname));
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' });
      return;
    }
    return route.fallback();
  });
  const seen = [];
  page.on('request', (req) => {
    if (req.method() !== 'POST') return;
    const url = new URL(req.url());
    seen.push(url.pathname);
    if (!/\/messages$/.test(url.pathname)) return;
    try { posts.push(JSON.parse(req.postData() || '{}').chat_id); } catch { /* not ours */ }
  });

  await waitForReady(page);
  await seedStray(page, UUID);
  await page.evaluate(() => location.reload());
  await waitForReady(page);
  await openSidebar(page);

  // ── S1 ──
  await page.waitForSelector(`#sessions-list li[data-chat-id="${REAL}"]`, { timeout: 5_000 });
  await pollUntil(page, (uuid) => {
    const ids = [...document.querySelectorAll('#sessions-list li[data-chat-id]')].map((li) => li.getAttribute('data-chat-id'));
    return !ids.includes(uuid) && ids.filter((id) => id.endsWith(uuid)).length === 1;
  }, UUID, { timeout: 5_000, label: 'S1: the sidebar must show the real chat once and no bare-id twin' });
  log('S1 sidebar: one row for the chat, no bare twin ✓');

  // ── S2 ──
  await pollUntil(page, async (uuid) => {
    const db = await new Promise((resolve, reject) => { const r = indexedDB.open('parley-conversations', 2); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
    const keys = await new Promise((resolve) => { const r = db.transaction('conversations', 'readonly').objectStore('conversations').getAllKeys(); r.onsuccess = () => resolve(r.result); });
    db.close();
    return !keys.includes(uuid);
  }, UUID, { timeout: 5_000, label: 'S2: the bare row must be removed from IndexedDB' });
  log(`S2 IndexedDB rows: ${JSON.stringify(await localRows(page))} ✓`);

  // ── S3 ── nothing on screen is bound to the bare id: a message typed now
  // must not go to it.
  const viewed = await page.evaluate(() => document.querySelector('#sessions-list li.active[data-chat-id]')?.getAttribute('data-chat-id') || null);
  assert(viewed !== UUID, `S3: the bare id must not be the open chat, got ${viewed}`);
  await clickRow(page, REAL);
  await pollUntil(page, (id) => document.querySelector('#sessions-list li.active[data-chat-id]')?.getAttribute('data-chat-id') === id, REAL, { timeout: 5_000, label: 'S3: the real chat opens' });
  await send(page, 'after-the-stray');
  const deadline = Date.now() + 5_000;
  while (!posts.length && Date.now() < deadline) await page.waitForTimeout(100);
  assert(posts.length === 1 && posts[0] === REAL, `S3: the send goes to the real chat only, posts=${JSON.stringify(posts)} POSTs seen=${JSON.stringify(seen.slice(-8))}`);
  assert(deletes.length === 0, `S3: nothing was deleted on the server, got ${JSON.stringify(deletes)}`);
  log(`S3 not reopened; send went to ${JSON.stringify(posts)} ✓`);
}
