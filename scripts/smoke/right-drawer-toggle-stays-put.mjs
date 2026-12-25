// Regression class (ported from rail-tabs-stay-put, 2026-12-25): a
// control that opens the drawer must not move when the drawer opens, or a
// click-click lands its second click on something else. The rail's tabs
// had that bug (they moved 24 px between states); with no rail, the one
// opener is the header toggle, and the header spans the window in both
// states (the panel starts under it), so the toggle stays put.
//
//   T1  the header toggle and the chat title keep their position and
//       size whether the drawer is open or closed; the tab row's tabs
//       keep theirs across tab switches
//   T2  the real gesture: two clicks at the same point on the toggle open
//       and then close the drawer, and the document in the reader never
//       changes

import { waitForReady, assert, waitOpenDocs, pollUntil } from './lib.mjs';

export const NAME = 'right-drawer-toggle-stays-put';
export const DESCRIPTION = 'Right drawer: the header toggle keeps its position across open/close and tabs keep theirs across switches; a double-click on the toggle opens then closes';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:rail-stay';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'Rail', messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_rs', timestamp: Date.now() / 1000 - 60 }], lastActiveAt: Date.now() });
}

const geo = (page) => page.evaluate(() => {
  const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; };
  return {
    open: !document.getElementById('pin-drawer')?.classList.contains('collapsed'),
    toggle: box(document.getElementById('btn-right-drawer')),
    newChat: box(document.getElementById('btn-new-chat-header')),
    tabs: Array.from(document.querySelectorAll('.right-drawer-rail-btn')).map(box),
    panelTop: Math.round(document.getElementById('pin-drawer').getBoundingClientRect().top),
    headerBottom: Math.round(document.querySelector('.header').getBoundingClientRect().bottom),
  };
});
const same = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  for (const [i, t] of ['Alpha notes', 'Bravo brief', 'Charlie memo'].entries()) {
    mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title: t, content: `# ${t}\n\n${'text. '.repeat(60)}`, format: 'markdown', path: `/w/stay-${i}.md`, displayed_at: Date.now() - (3 - i) * 1000 });
  }
  await waitOpenDocs(page, 3);
  await pollUntil(page, () => document.body.classList.contains('pin-drawer-open'), null, { timeout: 4_000, label: 'the pushed doc should open the drawer' });
  await page.waitForTimeout(400);

  // ── T1 ──────────────────────────────────────────────────────────────
  const a = await geo(page);
  await page.click('#btn-right-drawer');
  await pollUntil(page, () => document.getElementById('pin-drawer').classList.contains('collapsed'), null, { timeout: 4_000, label: 'T1: toggle should close' });
  const b = await geo(page);
  log(`T1 open: toggle ${JSON.stringify(a.toggle)} newChat ${JSON.stringify(a.newChat)} panelTop ${a.panelTop} headerBottom ${a.headerBottom}; closed: toggle ${JSON.stringify(b.toggle)} newChat ${JSON.stringify(b.newChat)}`);
  assert(a.open && !b.open, 'T1: precondition open → closed');
  assert(same(a.toggle, b.toggle), 'T1: the header toggle moved with the drawer state');
  assert(same(a.newChat, b.newChat), 'T1: the header actions moved with the drawer state');
  assert(a.panelTop >= a.headerBottom - 1, `T1: the panel must start under the header (panel ${a.panelTop}, header ${a.headerBottom})`);
  await page.click('#btn-right-drawer');
  await pollUntil(page, () => !document.getElementById('pin-drawer').classList.contains('collapsed'), null, { timeout: 4_000, label: 'T1: reopen' });
  const t0 = (await geo(page)).tabs;
  for (const id of ['btn-pin-drawer-rail', 'btn-activity-drawer-rail', 'btn-doc-drawer-rail']) {
    await page.click(`#${id}`);
    await page.waitForTimeout(200);
    const t = (await geo(page)).tabs;
    assert(t.length === 3 && t.every((r, i) => same(r, t0[i])), `T1: tabs moved after selecting ${id}`);
  }
  log('T1 toggle + header actions fixed across open/close; tabs fixed across switches ✓');

  // ── T2 — the real double-click ──────────────────────────────────────
  const selected = () => page.evaluate(() => import('/build/rightDrawer/docStore.mjs').then((m) => m.currentDoc()?.title || null));
  await page.click('#btn-right-drawer');
  await pollUntil(page, () => document.getElementById('pin-drawer').classList.contains('collapsed'), null, { timeout: 4_000, label: 'T2: close first' });
  const before = await selected();
  const { toggle } = await geo(page);
  const x = toggle.x + toggle.w / 2;
  const y = toggle.y + toggle.h / 2;
  await page.mouse.click(x, y);
  await page.waitForTimeout(600);
  const openAfterFirst = (await geo(page)).open;
  await page.mouse.click(x, y);
  await page.waitForTimeout(600);
  const openAfterSecond = (await geo(page)).open;
  const after = await selected();
  log(`T2 click 1 → open=${openAfterFirst}; click 2 at the same point → open=${openAfterSecond}; doc ${before} → ${after}`);
  assert(openAfterFirst && !openAfterSecond, 'T2: click-click on the toggle should open then close the drawer');
  assert(after === before, `T2: the double-click changed the document: ${before} → ${after}`);
}
