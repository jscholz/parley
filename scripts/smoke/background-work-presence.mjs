// Background work presence (2026-12-28): when the agent hands work to
// background sub-agents, the chat shows it — the drawer row's state slot
// (thin arcs + agent count), one live line at the end of the transcript
// that expands in place, the brand mark, and Activity's ephemeral Running
// group with a chat-wide stop. A turn in between does not remove the line;
// `units: []` does, and the agent's own "Background task finished" row
// stands in its place. Reload mid-work restores from the list metadata;
// ttl expiry clears a chat the sender stopped talking about.

import { waitForReady, openSidebar, clickRow, pollUntil, openDrawerTab, assert } from './lib.mjs';

export const NAME = 'background-work-presence';
export const DESCRIPTION = 'background envelope → row mark + live line (expand, counts, survives a turn) → Activity Running + stop → reload restores → units [] shows the finished row → ttl clears';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:mock-bgwork';
const OTHER = 'parley:mock-bgwork-other';

function units(calls = [27, 16]) {
  return [{
    id: 'deleg_mock1', kind: 'delegation', label: 'Evidence hunt', role: 'leaf', status: 'running',
    started_at: Date.now() / 1000 - 240, stoppable: true,
    children: [
      { id: 'deleg_mock1:0', label: 'Find primary evidence for the home-office deduction', api_calls: calls[0], tool: 'web_search', idle_s: 0.4 },
      { id: 'deleg_mock1:1', label: 'Collect 2026 donation receipts from mail', api_calls: calls[1], idle_s: 5 },
    ],
  }];
}

export function MOCK_SETUP(mock) {
  mock.setTurnLifecycle(true);
  mock.setAutoReplyEnabled(false);
  const t0 = Date.now() / 1000 - 600;
  mock.addChat(CHAT, { title: 'Tax return support', lastActiveAt: Date.now() - 1000, messages: [
    { role: 'user', content: 'Check the deduction evidence BGSEED', parley_id: 'umsg_bg_1', timestamp: t0 },
    { role: 'assistant', content: 'I have started two background agents.', parley_id: 'msg_bg_2', timestamp: t0 + 5 },
  ] });
  mock.addChat(OTHER, { title: 'Reading list', lastActiveAt: Date.now() - 60_000, messages: [
    { role: 'user', content: 'other seed', parley_id: 'umsg_bg_o', timestamp: t0 },
  ] });
}

const rowMark = (id) => `#sessions-list li[data-chat-id="${id}"] .sess-state-mark`;

async function waitStops(mock, chatId, timeout = 5_000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (mock.getBackgroundStops().includes(chatId)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSidebar(page);
  await clickRow(page, CHAT);
  await pollUntil(page, () => /BGSEED/.test(document.getElementById('transcript')?.textContent || ''), null,
    { label: 'chat did not open' });

  // ── 1. envelope → row mark + live line + brand ──────────────────────
  const rowH = () => page.evaluate((id) => document.querySelector(`#sessions-list li[data-chat-id="${id}"]`)?.getBoundingClientRect().height, CHAT);
  const h0 = await rowH();
  mock.setBackground(CHAT, units());
  const first = await pollUntil(page, (sel) => {
    const m = document.querySelector(sel);
    const line = document.querySelector('#transcript .bg-work');
    if (!m || !line) return null;
    return { kind: m.dataset.kind, count: m.textContent, aria: m.getAttribute('aria-label'),
      head: line.querySelector('.bg-work-head')?.textContent, text: line.textContent,
      last: document.querySelector('#transcript')?.lastElementChild?.classList.contains('bg-work'),
      brand: document.querySelector('.sb-brand-mark')?.dataset.work };
  }, rowMark(CHAT), { label: 'background mark / live line did not appear' });
  assert(first.kind === 'bg' && first.count === '2', `row mark: ${JSON.stringify(first)}`);
  assert(first.aria === '2 background agents working', `aria: ${first.aria}`);
  assert(first.head === '2 agents working' && /evidence hunt/.test(first.text) && /43 calls/.test(first.text)
    && /4 min/.test(first.text), `live line: ${first.text}`);
  assert(first.last, 'the live line is the last transcript row');
  assert(first.brand === 'bg', `brand mark: ${first.brand}`);
  assert(Math.abs((await rowH()) - h0) < 0.5, `the row changed height when the mark appeared: ${h0} → ${await rowH()}`);
  assert(await page.evaluate((sel) => !document.querySelector(sel)?.closest('.sess-snippet'), rowMark(CHAT)),
    'the mark must not sit in the line-clamped title');
  log('✓ row mark (bg, 2), live line, brand mark');

  // ── 2. expand in place: two children; collapse / expand by button ───
  const kids = await pollUntil(page, () => {
    const b = document.querySelector('#transcript .bg-work .bg-work-summary');
    const k = [...document.querySelectorAll('#transcript .bg-work .bg-work-kids:not([hidden]) .bg-work-kid')];
    return b && k.length ? { expanded: b.getAttribute('aria-expanded'), n: k.length, meta: k.map((e) => e.textContent) } : null;
  }, null, { label: 'desktop live line is not expanded' });
  assert(kids.expanded === 'true' && kids.n === 2, `children: ${JSON.stringify(kids)}`);
  assert(/27 calls · web_search · active now/.test(kids.meta[0]) && /between steps · 5 s ago/.test(kids.meta[1]),
    `child meta: ${JSON.stringify(kids.meta)}`);
  await page.click('#transcript .bg-work .bg-work-summary');
  await pollUntil(page, () => document.querySelector('#transcript .bg-work .bg-work-summary')?.getAttribute('aria-expanded') === 'false'
    && document.querySelector('#transcript .bg-work .bg-work-kids')?.hidden === true, null, { label: 'collapse did not apply' });
  await page.click('#transcript .bg-work .bg-work-summary');
  await pollUntil(page, () => document.querySelector('#transcript .bg-work .bg-work-summary')?.getAttribute('aria-expanded') === 'true',
    null, { label: 'expand did not apply' });
  log('✓ expands in place to two sub-agents, toggles by its button');

  // ── 3. counts update on the next envelope (same DOM node) ───────────
  await page.evaluate(() => { window.__bgLine = document.querySelector('#transcript .bg-work'); });
  mock.setBackground(CHAT, units([30, 20]));
  await pollUntil(page, () => /50 calls/.test(document.querySelector('#transcript .bg-work')?.textContent || '')
    && document.querySelector('#transcript .bg-work') === window.__bgLine, null, { label: 'counts did not update in place' });
  log('✓ counts update in place');

  // ── 4. a turn in between: fg mark wins, line survives ───────────────
  await page.evaluate(() => {
    window.__bgRemoved = false;
    new MutationObserver(() => { if (!document.querySelector('#transcript .bg-work')) window.__bgRemoved = true; })
      .observe(document.getElementById('transcript'), { childList: true, subtree: true });
  });
  mock.pushEnvelope({ type: 'turn_start', chat_id: CHAT, turn_id: 'turn_bg_1' });
  await pollUntil(page, (sel) => document.querySelector(sel)?.dataset.kind === 'fg'
    && document.querySelector('.sb-brand-mark')?.dataset.work === 'fg', rowMark(CHAT), { label: 'foreground mark did not win' });
  mock.pushReply(CHAT, 'Still on it — the agents keep working.');
  mock.pushEnvelope({ type: 'turn_end', chat_id: CHAT, turn_id: 'turn_bg_1', outcome: 'success', active_turns: 0 });
  await pollUntil(page, (sel) => document.querySelector(sel)?.dataset.kind === 'bg'
    && /keep working/.test(document.getElementById('transcript')?.textContent || '')
    && document.querySelector('#transcript')?.lastElementChild?.classList.contains('bg-work'),
  rowMark(CHAT), { label: 'after the turn the bg mark / last-row line did not return' });
  assert(!(await page.evaluate(() => window.__bgRemoved)), 'the live line was removed during a turn');
  log('✓ turn_start → fg mark; turn_end → bg mark; the line stayed and is still last');

  // ── 5. Activity › Running: group, children, stop calls the route ────
  await openDrawerTab(page, 'activity');
  const group = await pollUntil(page, (id) => {
    const u = document.querySelector(`#activity-drawer-panel .activity-running:not([hidden]) .bg-run-unit[data-chat-id="${id}"]`);
    return u ? { children: u.querySelectorAll('.bg-run-child').length, text: u.textContent,
      badge: document.getElementById('activity-drawer-count-rail')?.hidden,
      sec: document.querySelector('#activity-drawer-panel .activity-running .activity-sec')?.textContent } : null;
  }, CHAT, { label: 'Running group did not show' });
  assert(group.children === 2 && /Evidence hunt/.test(group.text) && /Tax return support · 2 agents/.test(group.text),
    `group: ${JSON.stringify(group)}`);
  assert(group.badge !== false, 'the Running group must not raise the Activity badge');
  assert(/Running/.test(group.sec) && /1 chat/.test(group.sec), `section: ${group.sec}`);
  assert(await page.evaluate((id) => {
    const u = document.querySelector(`#activity-drawer-panel .bg-run-unit[data-chat-id="${id}"]`);
    const open = u?.querySelector('button.bg-run-open');
    return !!open && !open.querySelector('button') && !u.matches('[role=button]')
      && open.parentElement === u.querySelector('.bg-run-stop')?.parentElement;
  }, CHAT), 'open and stop must be sibling buttons, never nested');
  await page.evaluate((id) => { window.__runBox = document.querySelector(`#activity-drawer-panel .bg-run-unit[data-chat-id="${id}"]`); }, CHAT);
  await page.click(`#activity-drawer-panel .bg-run-unit[data-chat-id="${CHAT}"] .bg-run-stop`);
  assert(await waitStops(mock, CHAT), `stop did not reach the route: ${JSON.stringify(mock.getBackgroundStops())}`);
  // A later update patches the same node in place.
  mock.setBackground(CHAT, units([31, 21]));
  await pollUntil(page, (id) => {
    const u = document.querySelector(`#activity-drawer-panel .bg-run-unit[data-chat-id="${id}"]`);
    return u === window.__runBox && /31 calls/.test(u.textContent);
  }, CHAT, { label: 'Running entry was rebuilt instead of patched' });
  log('✓ Activity Running group (2 sub-agents, no badge); stop POSTs the chat');

  // ── 6. reload mid-work: restored from the list metadata alone ───────
  mock.setBackground(CHAT, units([60, 40]), { silent: true });
  await page.reload();
  await waitForReady(page);
  await openSidebar(page);
  await pollUntil(page, (sel) => document.querySelector(sel)?.dataset.kind === 'bg', rowMark(CHAT),
    { label: 'row mark not restored after reload' });
  await clickRow(page, CHAT);
  await pollUntil(page, () => /100 calls/.test(document.querySelector('#transcript .bg-work')?.textContent || ''), null,
    { label: 'live line not restored from the list after reload' });
  log('✓ reload mid-work restores row mark + line from the list');

  // ── 7. units [] → line gone, the finished row stands in its place ───
  const chat = mock.getChat(CHAT);
  chat.messages.push({ role: 'user', content: '[ASYNC DELEGATION BATCH COMPLETE — deleg_mock1]\nBoth tasks finished.',
    origin: 'hermes', display_text: 'Background task finished', parley_id: 'umsg_bg_done', timestamp: Date.now() / 1000 });
  mock.setBackground(CHAT, []);
  await pollUntil(page, () => !document.querySelector('#transcript .bg-work'), null, { label: 'live line did not clear' });
  mock.pushEnvelope({ type: 'turn_start', chat_id: CHAT, turn_id: 'turn_bg_2' });
  mock.pushReply(CHAT, 'Both agents are back with results.');
  mock.pushEnvelope({ type: 'turn_end', chat_id: CHAT, turn_id: 'turn_bg_2', outcome: 'success', active_turns: 0 });
  await pollUntil(page, () => [...document.querySelectorAll('#transcript .line.parley-note summary')]
    .some((s) => s.textContent === 'Background task finished')
    && /agents are back/.test(document.getElementById('transcript')?.textContent || ''), null,
  { timeout: 10_000, label: 'the "Background task finished" row / follow-up did not render' });
  await pollUntil(page, (sel) => !document.querySelector(sel) && !document.querySelector('.sb-brand-mark')?.dataset.work,
    rowMark(CHAT), { label: 'row / brand mark did not go idle' });
  log('✓ units [] → line gone; "Background task finished" + follow-up turn; marks idle');

  // ── 7b. a missed turn_end: the list's turn_active clears the mark ────
  mock.pushEnvelope({ type: 'turn_start', chat_id: OTHER, turn_id: 'turn_lost' });
  await pollUntil(page, (sel) => document.querySelector(sel)?.dataset.kind === 'fg', rowMark(OTHER), { label: 'fg mark on the other chat' });
  mock.setTurnActive(OTHER, false);   // the server says no turn (its turn_end never reached us)
  await pollUntil(page, (sel) => !document.querySelector(sel), rowMark(OTHER), { timeout: 15_000, label: 'list refresh did not clear a stuck fg mark' });
  // Tidy the mock's own turn book (its server-side view) for the next step.
  mock.pushEnvelope({ type: 'turn_end', chat_id: OTHER, turn_id: 'turn_lost', outcome: 'success', active_turns: 0 });
  mock.setTurnActive(OTHER, null);
  log('✓ a missed turn_end is cleared by the list refresh');

  // ── 8. ttl expiry clears a chat the sender went quiet about ─────────
  // Envelope only; the list no longer lists it (a restarted gateway's
  // registry is empty), so nothing re-arms the state.
  mock.setBackground(OTHER, units(), { ttl_s: 1 });
  mock.setBackground(OTHER, [], { silent: true });
  await pollUntil(page, (sel) => document.querySelector(sel)?.dataset.kind === 'bg', rowMark(OTHER), { label: 'other chat mark did not show' });
  await pollUntil(page, (sel) => !document.querySelector(sel), rowMark(OTHER), { timeout: 12_000, label: 'ttl expiry did not clear the mark' });
  log('✓ ttl expiry clears the mark');
}
