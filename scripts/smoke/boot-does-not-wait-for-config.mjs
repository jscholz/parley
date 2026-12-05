// The app is usable the moment it opens: boot does not wait for /config.
//
// Field 2026-12-05: "when I first open up my phone and go to do new chat,
// it's not instantaneous … a few seconds". /config was fetched network-first
// and awaited before anything was wired — the transcript, the sidebar, the
// New chat button — so the app sat on screen inert for as long as that one
// request took (the radio and the tailnet waking up). Rig: /config delayed
// 3 s → app dead for 3 s; every other request delayed 3 s → no delay.
//
// With a config snapshot from an earlier launch:
//   1. /config held for 4 s: the last chat is on screen and New chat works
//      well inside that time;
//   2. when the held answer arrives changed (a renamed app), it is applied
//      without a reload;
//   3. /config failing outright does not stop boot either.
import { waitForReady, openSidebar, clickRow, pollUntil, assert } from './lib.mjs';

export const NAME = 'boot-does-not-wait-for-config';
export const DESCRIPTION = 'With a cached config the app boots and New chat works while /config is still in flight; a changed answer applies live; a failed one does not block';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:boot-config';
const HOLD_MS = 4000;

export function MOCK_SETUP(mock) {
  const t0 = Math.floor(Date.now() / 1000) - 600;
  mock.addChat(CHAT, { title: 'Boot config chat', source: 'parley', lastActiveAt: Date.now() - 1000, messages: [
    { role: 'user', content: 'hello', parley_id: 'umsg_bc1', timestamp: t0 }, { role: 'assistant', content: 'BOOT CONFIG MARKER', message_id: 'msg_bc1', timestamp: t0 + 1 } ] });
  mock.setAutoReplyEnabled?.(false);
}

const isConfig = (url) => url.pathname === '/config';
const freshChat = () => /New chat started/.test(document.getElementById('transcript')?.textContent || '') && !/BOOT CONFIG MARKER/.test(document.getElementById('transcript')?.textContent || '');

export default async function run({ page, log }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, () => /BOOT CONFIG MARKER/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 8000, label: 'chat did not paint' });
  await page.waitForTimeout(1500);   // snapshot + config cache written
  assert(await page.evaluate(() => !!localStorage.getItem('parley_config_cache')), 'the first launch must leave a config snapshot');

  // ── 1 + 2. /config held for 4 s, then answers with a renamed app ──
  let released = 0;
  await page.route(isConfig, async (route) => {
    await new Promise((r) => setTimeout(r, HOLD_MS));
    const res = await route.fetch();
    const body = await res.json();
    released = Date.now();
    await route.fulfill({ response: res, json: { ...body, appName: 'Renamed App' } });
  });
  const t0 = Date.now();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await pollUntil(page, () => /BOOT CONFIG MARKER/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: HOLD_MS - 1000, label: `the last chat was not on screen within ${HOLD_MS - 1000} ms of a reload while /config was held` });
  const painted = Date.now() - t0;
  assert(painted < HOLD_MS - 500, `the last chat appeared only after ${painted} ms — boot waited for /config (held ${HOLD_MS} ms)`);
  await page.evaluate(() => document.getElementById('sb-new-chat').click());
  await pollUntil(page, freshChat, null, { timeout: 1500, label: 'New chat did nothing while /config was held' });
  const usable = Date.now() - t0;
  assert(released === 0, `New chat only worked after /config answered (${usable} ms)`);
  log(`/config held ${HOLD_MS} ms: chat on screen at ${painted} ms, New chat worked at ${usable} ms ✓`);
  await pollUntil(page, () => document.title === 'Renamed App', null, { timeout: HOLD_MS + 4000, label: 'the changed config (app name) was not applied when it arrived' });
  log('the late, changed config was applied without a reload ✓');
  await page.unroute(isConfig);

  // ── 3. /config failing does not block boot ──
  await page.route(isConfig, (route) => route.abort('failed'));
  const t1 = Date.now();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await pollUntil(page, () => !!document.getElementById('composer-input') && document.querySelectorAll('#sessions-list li').length > 0, null, { timeout: 3000, label: 'boot stalled when /config failed' });
  await page.evaluate(() => { const b = document.getElementById('sb-new-chat'); b.click(); });
  log(`/config failing: app up in ${Date.now() - t1} ms ✓`);
  await page.unroute(isConfig);
}
