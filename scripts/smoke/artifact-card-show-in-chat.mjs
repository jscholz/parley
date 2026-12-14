// "Show in chat" (docs/ARTIFACTS.md → "Jumping back from a document"):
// the reader's Open-chat button opens the document's chat AT its card,
// through the same drill search hits use (drillToChatMessage → ?around=).
//
// Boundary-adversarial on purpose: the card sits 105 rows above the tail
// of a 120-row chat whose first page is 30 rows, and the around window
// (40) does not reach that page — so the jump can only land through the
// around-window path, never because the card happened to be on page one.
//
//   S1  a document whose card is in ANOTHER chat: Open chat switches to
//       that chat, fetches ?around=<artifact_id>, and the card is in view
//       (and flashed) — not just "the chat opened at its tail"
//   S2  the id comes from GET /api/parley/docs/{id} (the server's current
//       answer), so a doc that was shelved before cards existed jumps too
//   S3  clicking the card it landed on opens the same document again

import { waitForReady, pollUntil, assert, shot } from './lib.mjs';

export const NAME = 'artifact-card-show-in-chat';
export const DESCRIPTION = 'Doc reader "Open chat" drills to the document\'s transcript card through ?around=<artifact_id>, staged deeper than one page';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

const DEEP = 'parley:artifact-drill-deep';
const VIEWED = 'parley:artifact-drill-viewed';
const ART = 'art_00000000000003a1';
const DOC = { path: '/w/roadmap.md', title: 'Roadmap', content: '# Roadmap\n\nDRILL-DOC-MARK' };
const ROWS = 120;
const CARD_AT = 15;

export function MOCK_SETUP(mock) {
  const t0 = Math.floor(Date.now() / 1000) - 86_400;
  // The cache already knows the card (as the proxy's does once a showing
  // was recorded); the shelf entry below never heard of it.
  const docId = mock.seedDoc({ ...DOC, chat_id: DEEP, artifact_id: ART, artifact_chat_id: DEEP });
  const messages = [];
  for (let i = 0; i < ROWS; i++) {
    if (i === CARD_AT) {
      messages.push({ role: 'notification', kind: 'artifact', parley_id: ART, content: '📄 **Roadmap**', timestamp: t0 + i * 60,
        artifact: { doc_id: docId, title: DOC.title, format: 'markdown', path: DOC.path } });
      continue;
    }
    const user = i % 2 === 0;
    messages.push({
      role: user ? 'user' : 'assistant', parley_id: `${user ? 'umsg' : 'msg'}_drill_${i}`, timestamp: t0 + i * 60,
      content: i === ROWS - 1 ? 'DEEP-TAIL-MARK' : `Deep chat row ${i} — ${'filler text to give the row some height. '.repeat(3)}`,
    });
  }
  mock.addChat(DEEP, { title: 'Roadmap discussion', messages, lastActiveAt: Date.now() - 600_000 });
  mock.addChat(VIEWED, {
    title: 'Somewhere else', lastActiveAt: Date.now() - 1000,
    messages: [{ role: 'user', content: 'VIEWED-SEED-MARK', parley_id: 'umsg_drill_viewed', timestamp: t0 + 90_000 }],
  });
  mock.setHistoryFirstPageLimit(30);
  // On the shelf from another device, from before cards: no artifact id.
  mock.setDocShelf({ docs: [{ id: docId, title: DOC.title, path: DOC.path, format: 'markdown', chatId: DEEP }], order: [docId] });
}

export default async function run({ page, log }) {
  const around = [];
  page.on('request', (r) => { const u = r.url(); if (u.includes('/messages') && u.includes('around=')) around.push(u); });
  await waitForReady(page);
  await pollUntil(page, () => /VIEWED-SEED-MARK/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 8000, label: 'viewed chat did not render' });

  // The shelf sync brought the document in (silently). Put it in the reader.
  await pollUntil(page, async () => (await import('/build/rightDrawer/docStore.mjs')).listDocs().some((d) => d.title === 'Roadmap'), null, { timeout: 8000, label: 'shelf doc never arrived' });
  await page.evaluate(() => document.querySelector('#doc-rail-tabs .doc-rail-tab')?.click());
  await pollUntil(page, () => document.body.classList.contains('pin-drawer-open')
    && !!document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes('DRILL-DOC-MARK')
    && !!document.querySelector('#doc-drawer-body .doc-drawer-openchat'), null, { timeout: 8000, label: 'reader with the Open-chat button did not come up' });
  const before = await page.evaluate(async () => {
    const d = (await import('/build/rightDrawer/docStore.mjs')).listDocs().find((x) => x.title === 'Roadmap');
    return { artifactId: d?.artifactId || null };
  });
  log(`reader up; the shelf entry's own card id: ${before.artifactId ?? '∅'} (S2: must jump regardless)`);

  // Record the flash: it lasts 1.5 s, so watch for it rather than sample.
  await page.evaluate((art) => {
    window.__artFlash = false;
    new MutationObserver(() => {
      if (document.querySelector(`#transcript [data-key="${art}"].search-target-flash`)) window.__artFlash = true;
    }).observe(document.getElementById('transcript'), { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  }, ART);

  // S1 — Open chat.
  await page.evaluate(() => document.querySelector('#doc-drawer-body .doc-drawer-openchat').click());
  const landed = await pollUntil(page, (art) => {
    const t = document.getElementById('transcript');
    const row = t?.querySelector(`.artifact-row[data-key="${art}"]`);
    if (!row) return null;
    const tr = t.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    const inView = r.top >= tr.top - 1 && r.bottom <= tr.bottom + 1;
    if (!inView) return null;
    return {
      top: Math.round(r.top - tr.top), title: row.querySelector('.artifact-card-title')?.textContent,
      text: t.textContent.includes('Deep chat row 14') && t.textContent.includes('Deep chat row 16'),
      cards: t.querySelectorAll('.artifact-row').length,
    };
  }, ART, { timeout: 12_000, label: 'S1: Open chat did not land on the document\'s card' });
  assert(landed.title === 'Roadmap' && landed.text && landed.cards === 1, `S1: landed on the card among its neighbours: ${JSON.stringify(landed)}`);
  assert(around.some((u) => u.includes(encodeURIComponent(DEEP)) && u.includes(`around=${ART}`)), `S1: the jump must go through ?around=${ART}; saw ${JSON.stringify(around)}`);
  await pollUntil(page, () => window.__artFlash === true, null, { timeout: 4000, label: 'S1: the card was not flashed like a search hit' });
  log(`S1 Open chat → ?around=${ART} → card in view (top ${landed.top}px), flashed ✓`);

  // The position holds once the drill settles (the tail page lands after).
  await pollUntil(page, async () => {
    const store = await import('/build/transcript/store.mjs');
    return store.getState('parley:artifact-drill-deep').durable.some((d) => d.content === 'DEEP-TAIL-MARK');
  }, null, { timeout: 10_000, label: 'tail never joined the drilled window' });
  const held = await pollUntil(page, (art) => {
    const t = document.getElementById('transcript');
    const row = t?.querySelector(`.artifact-row[data-key="${art}"]`);
    if (!row) return null;
    const tr = t.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    return r.top >= tr.top - 1 && r.bottom <= tr.bottom + 1 ? { top: Math.round(r.top - tr.top) } : null;
  }, ART, { timeout: 6000, label: 'S1: the card left the view after the drill settled' });
  log(`card still in view after the tail joined (top ${held.top}px) ✓`);
  await shot(page, 'drill-landing-on-card');

  // S2 — the jump recorded the card on the shelf entry.
  const after = await page.evaluate(async () => {
    const d = (await import('/build/rightDrawer/docStore.mjs')).listDocs().find((x) => x.title === 'Roadmap');
    return { artifactId: d?.artifactId || null, artifactChatId: d?.artifactChatId || null };
  });
  assert(after.artifactId === ART && after.artifactChatId === DEEP, `S2: the server's answer is remembered on the doc: ${JSON.stringify(after)}`);
  log('S2 id came from GET /docs/{id} and is remembered ✓');

  // S3 — and back: the card opens the document.
  await page.evaluate((art) => document.querySelector(`#transcript .artifact-row[data-key="${art}"] .artifact-card`).click(), ART);
  await pollUntil(page, () => document.body.classList.contains('pin-drawer-open')
    && /Roadmap/.test(document.querySelector('#doc-drawer-body .doc-drawer-title-text')?.textContent || '')
    && !!document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes('DRILL-DOC-MARK'), null, { timeout: 6000, label: 'S3: the card did not open the document' });
  log('S3 the landed card opens the document ✓');
}
