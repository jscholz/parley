// Regression: closing a long document required scrolling to the top
//
// The reader head is ONE sticky block, first in the body:
//   H1  structure — exactly one head; it holds the title row (glyph,
//       title, ✕), the actions in the spec order (Chat · Full screen ·
//       ⋯ · ✕; Full screen desktop only) and the meta line ("Markdown ·
//       updated 2s ago"); nothing but the head precedes the document
//       (2026-12-16 web↔iPhone unification, "Document header")
//   H2  the ✕ is reachable at ANY scroll position: scrolled deep into the
//       document the head still sits at the top of the viewport, the ✕ is
//       the element under its own centre, and clicking it closes the doc
//   H3  a leading `# <title>` heading is not printed twice; a different
//       heading is kept
//   H4  the list rows: close shows on hover where a pointer can hover and
//       is always visible on touch; the active row carries the accent bar
//   H5  full screen (desktop): the same head sticks inside the reading
//       column; a phone offers no full screen (the sheet is the screen)
//
// Polls, never one-shot samples (feedback_smokes_poll_dont_sample).

import { waitForReady, assert, pollUntil, waitOpenDocs, openDocRow } from './lib.mjs';

export const NAME = 'doc-reader-head';
export const DESCRIPTION = 'Doc reader head: one sticky two-line block, close reachable at any scroll, no duplicated title heading, hover-only row controls on desktop';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

const CHAT = 'parley:doc-head';

export function MOCK_SETUP(mock) {
  mock.addChat(CHAT, { title: 'Doc head', messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_dh', timestamp: Date.now() / 1000 - 60 }], lastActiveAt: Date.now() });
}

const long = (h) => `# ${h}\n\n${Array.from({ length: 24 }, (_, i) => `## Section ${i + 1}\n\n${'Prose that fills the reading column and keeps going for a while. '.repeat(8)}\n`).join('\n')}`;

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  const phone = await page.evaluate(() => window.innerWidth < 700);
  // Alpha's body opens with its own title; Bravo's with a different heading.
  mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title: 'Alpha brief', content: long('Alpha brief'), format: 'markdown', path: '/w/alpha-brief.md', displayed_at: Date.now() - 2000 });
  mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title: 'Bravo memo', content: long('Different heading'), format: 'markdown', path: '/w/bravo-memo.md', displayed_at: Date.now() - 1000 });
  await waitOpenDocs(page, 2, { label: 'docs did not arrive' });
  // Make sure the reader is showing (desktop: pushes auto-open; phone: open the drawer).
  // On-screen = the head's ✕ sits inside the viewport (on a phone the
  // drawer is an overlay that a push does not open by itself).
  const onScreen = () => page.evaluate(() => { const r = document.querySelector('#doc-drawer-body .doc-drawer-remove')?.getBoundingClientRect(); return !!r && r.left >= 0 && r.right <= window.innerWidth && !document.getElementById('doc-drawer-body')?.hidden; });
  // Same recipe as doc-close-notice-never-blocks: the newest doc's row in
  // the Documents list opens the reader (and, on a phone, the sheet).
  if (!(await onScreen())) await openDocRow(page, -1);
  await pollUntil(page, () => { const r = document.querySelector('#doc-drawer-body .doc-drawer-remove')?.getBoundingClientRect(); return !!r && r.left >= 0 && r.right <= window.innerWidth; }, null, { timeout: 4_000, label: 'reader did not come on screen' });
  await page.waitForTimeout(350);   // drawer slide-in
  // Read Bravo first (newest), switch to Alpha for the title check later.
  const current = () => page.evaluate(() => import('/build/rightDrawer/docStore.mjs').then((m) => m.currentDoc()?.title || null));

  // ── H1 — structure ──────────────────────────────────────────────────
  const s1 = await page.evaluate(() => {
    const body = document.getElementById('doc-drawer-body');
    const heads = body.querySelectorAll('.doc-drawer-header');
    const h = heads[0];
    const kids = Array.from(body.children).map((el) => el.className.split(' ')[0]);
    return {
      heads: heads.length,
      first: kids[0],
      titleInHead: !!h?.querySelector('.doc-drawer-title .doc-drawer-title-text'),
      closeInHead: !!h?.querySelector('.doc-drawer-title .doc-drawer-remove'),
      actions: ['doc-drawer-metaline', 'doc-drawer-meta', 'doc-drawer-openchat', 'doc-drawer-expand', 'doc-drawer-more'].filter((c) => !h?.querySelector(`.${c}`)),
      order: Array.from(h?.querySelectorAll('.doc-drawer-openchat, .doc-drawer-expand, .doc-drawer-more, .doc-drawer-remove') || [])
        .filter((el) => getComputedStyle(el).display !== 'none').map((el) => el.className.split(' ')[0].replace('doc-drawer-', '')).join(','),
      meta: h?.querySelector('.doc-drawer-metaline')?.textContent || '',
      metaFont: h ? getComputedStyle(h.querySelector('.doc-drawer-metaline')).fontFamily : '',
      strayRows: kids.filter((c) => c === 'doc-drawer-title' || c === 'doc-drawer-actions').length,
      sticky: h ? getComputedStyle(h).position : null,
      bg: h ? getComputedStyle(h).backgroundColor : null,
    };
  });
  log(`H1 ${JSON.stringify(s1)}`);
  assert(s1.heads === 1 && s1.first === 'doc-drawer-header', `H1: expected one head first in the body, got ${s1.heads} / first ${s1.first}`);
  assert(s1.titleInHead && s1.closeInHead, 'H1: title row must hold the title text and the ✕');
  assert(s1.actions.length === 0, `H1: head is missing ${s1.actions.join(', ')}`);
  const wantOrder = phone ? 'openchat,more,remove' : 'openchat,expand,more,remove';
  assert(s1.order === wantOrder, `H1: actions must read ${wantOrder}, got ${s1.order}`);
  assert(/^Markdown · updated \d+s ago$/.test(s1.meta), `H1: meta line should read "Markdown · updated Ns ago", got "${s1.meta}"`);
  assert(!/mono/i.test(s1.metaFont), `H1: meta line must be proportional, got ${s1.metaFont}`);
  assert(s1.strayRows === 0, 'H1: title/action rows must live inside the head, not loose in the body');
  assert(s1.sticky === 'sticky' && s1.bg !== 'rgba(0, 0, 0, 0)', `H1: head must be sticky and opaque (${s1.sticky}, ${s1.bg})`);

  // ── H2 — ✕ reachable deep in the document ───────────────────────────
  // Write the offset on every tick, not once: a single write can be lost
  // when the body is not scrollable yet (sheet still laying out under
  // load) or is reverted by the reader's position restore (doc.ts
  // restoreScroll re-applies the saved offset for ~600 ms after a
  // render). Failed once this way in a loaded phone run (2026-12-25).
  await pollUntil(page, () => { const b = document.getElementById('doc-drawer-body'); if (b.scrollTop <= 1000) b.scrollTop = 1500; return b.scrollTop > 1000; }, null, { timeout: 2_000, label: 'H2: body did not scroll' });
  const s2 = await page.evaluate(() => {
    const b = document.getElementById('doc-drawer-body');
    const h = b.querySelector('.doc-drawer-header');
    const x = h.querySelector('.doc-drawer-remove');
    const br = b.getBoundingClientRect(); const hr = h.getBoundingClientRect(); const xr = x.getBoundingClientRect();
    const hit = document.elementFromPoint(xr.left + xr.width / 2, xr.top + xr.height / 2);
    const desc = (el) => el ? `${el.tagName.toLowerCase()}#${el.id || ''}.${String(el.className?.baseVal ?? el.className ?? '').split(' ')[0]}` : 'null';
    return { scrollTop: b.scrollTop, headTop: Math.round(hr.top - br.top), xVisible: xr.top >= br.top && xr.bottom <= br.bottom, hitIsX: !!hit?.closest('.doc-drawer-remove'), hit: desc(hit), x: [Math.round(xr.left), Math.round(xr.top), Math.round(xr.width), Math.round(xr.height)], vw: window.innerWidth };
  });
  log(`H2 scrolled ${s2.scrollTop}: head top ${s2.headTop}px from body top, ✕ visible ${s2.xVisible}, hit ${s2.hitIsX}`);
  assert(s2.headTop <= 1 && s2.xVisible && s2.hitIsX, `H2: the ✕ is not at hand when scrolled: ${JSON.stringify(s2)}`);
  const before = await current();
  await page.click('#doc-drawer-body .doc-drawer-remove');
  await pollUntil(page, (t) => import('/build/rightDrawer/docStore.mjs').then((m) => m.currentDoc()?.title !== t), before, { timeout: 3_000, label: 'H2: click on the scrolled ✕ did not close the doc' });
  const after = await current();
  log(`H2 ✕ at scroll closed "${before}" → now "${after}" ✓`);

  // ── H3 — no duplicated title heading ────────────────────────────────
  // After closing Bravo (newest, read first) Alpha is up: its body opened
  // with "# Alpha brief", which the head already says.
  const s3 = await page.evaluate(() => {
    const c = document.querySelector('#doc-drawer-body .doc-drawer-content');
    const h1s = Array.from(c?.querySelectorAll('h1') || []).map((h) => h.textContent.trim());
    const title = document.querySelector('#doc-drawer-body .doc-drawer-title-text')?.textContent.trim();
    return { title, h1s, firstHeading: c?.querySelector('h1, h2')?.textContent.trim() };
  });
  log(`H3 ${JSON.stringify(s3)}`);
  assert(s3.title === 'Alpha brief', `H3: expected Alpha up, got ${s3.title}`);
  assert(!s3.h1s.includes('Alpha brief'), 'H3: the title heading is printed twice');
  assert(s3.firstHeading === 'Section 1', `H3: the document should open at its first real heading, got ${s3.firstHeading}`);
  // Re-push Bravo (different heading) and confirm it is kept.
  mock.pushEnvelope({ type: 'doc_show', chat_id: CHAT, title: 'Bravo memo', content: long('Different heading'), format: 'markdown', path: '/w/bravo-memo.md', displayed_at: Date.now() });
  await pollUntil(page, () => document.querySelector('#doc-drawer-body .doc-drawer-title-text')?.textContent.includes('Bravo'), null, { timeout: 3_000, label: 'H3: Bravo did not come back' });
  const kept = await page.evaluate(() => Array.from(document.querySelectorAll('#doc-drawer-body .doc-drawer-content h1')).map((h) => h.textContent.trim()));
  assert(kept.includes('Different heading'), `H3: a heading that differs from the title must stay (${kept.join(', ')})`);
  log('H3 duplicate title dropped, different heading kept ✓');

  // ── H4 — list rows ──────────────────────────────────────────────────
  await page.click('#btn-doc-drawer-rail');   // reader → the list
  await pollUntil(page, () => document.querySelectorAll('.doc-shelf-item').length >= 2, null, { timeout: 3_000, label: 'H4: list did not show' });
  const rowState = () => page.evaluate(() => Array.from(document.querySelectorAll('.doc-shelf-item')).map((li) => ({
    active: li.classList.contains('active'),
    // Active = the selected-row wash (the mock's .row.sel, 2026-12-25;
    // it used to be an accent bar shared with the rail's doc tabs).
    bg: getComputedStyle(li).backgroundColor,
    closeOpacity: Number(getComputedStyle(li.querySelector('.doc-shelf-item-close')).opacity),
  })));
  const rest = await rowState();
  log(`H4 at rest ${JSON.stringify(rest)}`);
  const activeRows = rest.filter((r) => r.active);
  const clear = (c) => c === 'rgba(0, 0, 0, 0)' || c === 'transparent';
  assert(activeRows.length === 1 && !clear(activeRows[0].bg), `H4: exactly one active row with the selected wash: ${JSON.stringify(rest)}`);
  assert(rest.filter((r) => !r.active).every((r) => clear(r.bg)), `H4: inactive rows carry no wash at rest: ${JSON.stringify(rest)}`);
  if (phone) {
    assert(rest.every((r) => r.closeOpacity === 1), 'H4 phone: row close must be always visible on touch');
  } else {
    assert(rest.every((r) => r.closeOpacity === 0), 'H4: row close should be hidden until hover');
    await page.hover('.doc-shelf-item:not(.active)');
    await pollUntil(page, () => Number(getComputedStyle(document.querySelector('.doc-shelf-item:not(.active) .doc-shelf-item-close')).opacity) === 1, null, { timeout: 2_000, label: 'H4: hover did not reveal the row close' });
    await page.click('.doc-shelf-item:not(.active) .doc-shelf-item-close');
    await pollUntil(page, () => document.querySelectorAll('.doc-shelf-item').length === 1, null, { timeout: 3_000, label: 'H4: the hover-revealed close did not close the row' });
    log('H4 hover reveals the row close; it works ✓');
  }

  // ── H5 — full screen keeps the sticky head ──────────────────────────
  await page.evaluate(() => document.querySelector('.doc-shelf-item-main')?.click());
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .doc-drawer-expand'), null, { timeout: 3_000, label: 'H5: reader did not return' });
  if (phone) {
    const shown = await page.evaluate(() => getComputedStyle(document.querySelector('#doc-drawer-body .doc-drawer-expand')).display !== 'none');
    assert(!shown, 'H5 phone: full screen is a desktop mode — no expand button in the sheet');
    log('H5 phone: no full-screen button ✓');
    return;
  }
  await page.click('#doc-drawer-body .doc-drawer-expand');
  await pollUntil(page, () => !!document.querySelector('.doc-fullscreen .doc-drawer-header'), null, { timeout: 3_000, label: 'H5: full screen did not open' });
  await page.evaluate(() => { document.querySelector('.doc-fullscreen-column').scrollTop = 1500; });
  await pollUntil(page, () => document.querySelector('.doc-fullscreen-column').scrollTop > 1000, null, { timeout: 2_000, label: 'H5: column did not scroll' });
  const s5 = await page.evaluate(() => {
    const col = document.querySelector('.doc-fullscreen-column');
    const h = col.querySelector('.doc-drawer-header');
    const x = h.querySelector('.doc-drawer-remove');
    const cr = col.getBoundingClientRect(); const hr = h.getBoundingClientRect(); const xr = x.getBoundingClientRect();
    return { headTop: Math.round(hr.top - cr.top), hitIsX: !!document.elementFromPoint(xr.left + xr.width / 2, xr.top + xr.height / 2)?.closest('.doc-drawer-remove') };
  });
  log(`H5 full screen scrolled: head ${s5.headTop}px from column top, ✕ hit ${s5.hitIsX}`);
  assert(s5.headTop <= 1 && s5.hitIsX, `H5: head does not stick in full screen: ${JSON.stringify(s5)}`);
  await page.click('.doc-fullscreen-close');
  await pollUntil(page, () => !document.querySelector('.doc-fullscreen'), null, { timeout: 3_000, label: 'H5: did not exit' });
  log('reader head: one sticky block, close at any scroll, no double title ✓');
}
