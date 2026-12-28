// Background presence must never create transcript state for a chat
// (round-2 review, 2026-12-28). Boot restores the last chat's transcript
// from the IndexedDB snapshot and only then fetches it; if the drawer list
// (turn_active: true, background units) or a background envelope lands
// first, presence used to create an EMPTY chat state, the reconciler wiped
// the restored bubbles, the empty DOM was saved over the snapshot, and New
// chat was swallowed as "already on an empty chat". Here the chat's fetch
// is held open (20 s) so the restored snapshot is all there is meanwhile.
// (Not a failing fetch: a boot resume that FAILS empties the transcript on
// its own, before this feature too — checked on the pre-feature commit.)

import { waitForReady, openSidebar, clickRow, pollUntil, assert } from './lib.mjs';

export const NAME = 'background-boot-snapshot';
export const DESCRIPTION = 'list turn_active + background envelope before the boot chat hydrates: restored snapshot DOM and IDB snapshot untouched, New chat still works';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:mock-bgboot';
const SEED = 'BGBOOT-SEED-ROW';

const UNITS = [{ id: 'deleg_boot', kind: 'delegation', label: 'Evidence hunt', status: 'running', started_at: Date.now() / 1000 - 60,
  stoppable: true, children: [{ id: 'deleg_boot:0', label: 'Find receipts', api_calls: 3, idle_s: 0.5 }] }];

export function MOCK_SETUP(mock) {
  mock.setTurnLifecycle(true);
  mock.setAutoReplyEnabled(false);
  const t0 = Date.now() / 1000 - 300;
  mock.addChat(CHAT, { title: 'Boot snapshot chat', lastActiveAt: Date.now() - 1000, messages: [
    { role: 'user', content: `${SEED} question`, parley_id: 'umsg_bb_1', timestamp: t0 },
    { role: 'assistant', content: `${SEED} answer`, parley_id: 'msg_bb_2', timestamp: t0 + 5 },
  ] });
}

const snapshotHtml = () => new Promise((resolve) => {
  const req = indexedDB.open('parley-chat', 1);
  req.onerror = () => resolve(null);
  req.onsuccess = () => {
    try {
      const g = req.result.transaction('transcripts', 'readonly').objectStore('transcripts').get('current');
      g.onsuccess = () => { resolve(g.result?.html ?? null); req.result.close(); };
      g.onerror = () => resolve(null);
    } catch { resolve(null); }
  };
});

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, (s) => (document.getElementById('transcript')?.textContent || '').includes(s), SEED, { label: 'chat did not open' });
  await pollUntil(page, snapshotHtml, null, { label: 'no snapshot saved' })
    .then(() => pollUntil(page, async (s) => {
      const req = indexedDB.open('parley-chat', 1);
      const html = await new Promise((r) => { req.onsuccess = () => { const g = req.result.transaction('transcripts').objectStore('transcripts').get('current'); g.onsuccess = () => { r(g.result?.html || ''); req.result.close(); }; }; req.onerror = () => r(''); });
      return html.includes(s);
    }, SEED, { label: 'snapshot does not hold the chat' }));
  log('✓ snapshot saved with the chat');

  // Server side: a turn and background work run in the chat; its fetch hangs.
  mock.setMessageDelay(CHAT, 20_000);
  mock.setTurnActive(CHAT, true);
  mock.setBackground(CHAT, UNITS, { silent: true });
  // Watch every snapshot write and the transcript from the first script on.
  await page.addInitScript((seed) => {
    window.__badWrites = 0;
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (v, k) {
      if (this.name === 'transcripts' && v && typeof v.html === 'string' && !v.html.includes(seed)) window.__badWrites++;
      return put.call(this, v, k);
    };
    window.__seedLost = false;
    const arm = () => {
      const t = document.getElementById('transcript');
      if (!t) return requestAnimationFrame(arm);
      let had = t.textContent.includes(seed);
      new MutationObserver(() => {
        const has = t.textContent.includes(seed);
        if (had && !has) window.__seedLost = true;
        had = had || has;
      }).observe(t, { childList: true, subtree: true, characterData: true });
    };
    arm();
  }, SEED);
  await page.reload();
  await waitForReady(page);
  const boot = await pollUntil(page, (s) => {
    const has = (document.getElementById('transcript')?.textContent || '').includes(s);
    return (has || window.__seedLost || window.__badWrites) ? { has, lost: window.__seedLost, bad: window.__badWrites } : null;
  }, SEED, { label: 'the boot snapshot was never restored' });
  assert(boot.has && !boot.lost && !boot.bad, `boot: restored snapshot wiped before hydration: ${JSON.stringify(boot)}`);
  // Envelopes before hydration, too — re-sent like the plugin's keepalives
  // (an envelope that lands before the stream subscribes is simply missed).
  const keepalive = setInterval(() => mock.setBackground(CHAT, UNITS), 500);
  mock.setBackground(CHAT, UNITS);
  await openSidebar(page);
  // Wait until presence has applied the list and the envelope (the row's
  // mark shows), then past the snapshot debounce.
  const t = await pollUntil(page, (id) => document.querySelector(`#sessions-list li[data-chat-id="${id}"] .sess-state-mark`) ? Date.now() : 0,
    CHAT, { label: 'presence never applied the list' }).catch(async (e) => {
    const units = await page.evaluate(async (id) => {
      try { const m = await import('/build/background/store.mjs'); return m.backgroundUnits(id).length; } catch (x) { return String(x); }
    }, CHAT);
    const d = await page.evaluate((id) => ({ row: document.querySelector(`#sessions-list li[data-chat-id="${id}"]`)?.outerHTML?.slice(0, 400),
      rows: document.querySelectorAll('#sessions-list li[data-chat-id]').length, lost: window.__seedLost, bad: window.__badWrites }), CHAT);
    clearInterval(keepalive);
    throw new Error(`${e.message} units=${units} ${JSON.stringify({ ...d, row: undefined })}`);
  });
  await pollUntil(page, (since) => Date.now() - since > 1_200, t, { label: 'clock' });
  clearInterval(keepalive);
  const st = await page.evaluate((s) => ({ lost: window.__seedLost, bad: window.__badWrites,
    has: (document.getElementById('transcript')?.textContent || '').includes(s) }), SEED);
  assert(!st.lost && st.has, `the restored snapshot DOM was wiped: ${JSON.stringify(st)}`);
  assert(st.bad === 0, `an empty transcript was saved over the snapshot (${st.bad} writes)`);
  const html = await page.evaluate(snapshotHtml);
  assert(html && html.includes(SEED), 'the stored snapshot no longer holds the chat');
  log('✓ restored DOM and stored snapshot untouched by presence');

  // New chat must not be swallowed as "already on an empty chat".
  await page.evaluate(() => document.getElementById('sb-new-chat')?.click());
  await pollUntil(page, (s) => !(document.getElementById('transcript')?.textContent || '').includes(s), SEED,
    { label: 'New chat was swallowed' });
  log('✓ New chat works');
  mock.setMessageDelay(CHAT, 0);
}
