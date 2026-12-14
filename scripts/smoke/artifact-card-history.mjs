// Artifact cards (docs/ARTIFACTS.md) from HISTORY: a chat's messages page
// carries rows with role 'notification' + kind 'artifact'. Before cards
// the web app drew them as a "🔔 artifact" notification line that opened
// nothing.
//
//   H1  each such row is a card (`.artifact-row[data-key=art_…]`), not a
//       notification bubble: no speaker, no timestamp, no action row
//   H2  it raises nothing: no banner, no unread chip, no Activity item
//   H3  the "New" divider never anchors on a card — it lands on the first
//       real message after it
//   H4  click opens the document in the right-drawer reader (content from
//       GET /api/parley/docs/{doc_id}); Enter does the same; a finished
//       meeting opens its transcript by capture id
//   H5  an unknown future `artifact.format` still draws a generic card
//       that opens
//   H6  anatomy matches the native card: raised surface, icon tile,
//       title, subtitle, chevron; control radius

import { waitForReady, pollUntil, assert, shot } from './lib.mjs';

export const NAME = 'artifact-card-history';
export const DESCRIPTION = 'History rows of kind "artifact" render as cards (not notifications, no banner/badge/divider anchor); click and Enter open the document in the right drawer; unknown formats get a generic card';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

const CHAT = 'parley:artifact-history';
const T = Math.floor(Date.now() / 1000) - 3600;
const DOC = { path: '/w/q3-plan.md', title: 'Q3 plan', content: '# Q3 plan\n\nARTIFACT-DOC-MARK — ship cards.' };
const HTML = { path: '/w/dashboard.html', title: 'Launch dashboard', format: 'html', content: '<h1>ARTIFACT-HTML-MARK</h1>' };
const FUTURE = { path: '/w/scene.usdz', title: 'Kitchen scan', format: 'usdz-scene', content: 'ARTIFACT-FUTURE-MARK raw bytes' };
const CAP = 'cap_1797000000000_a1b2c3';

export function MOCK_SETUP(mock) {
  const docId = mock.seedDoc(DOC);
  const htmlId = mock.seedDoc(HTML);
  const futureId = mock.seedDoc(FUTURE);
  mock.addChat(CHAT, {
    title: 'Planning with cards',
    lastActiveAt: Date.now() - 1000,
    messages: [
      { role: 'user', content: 'Can you pull up the Q3 plan?', parley_id: 'umsg_ah_1', timestamp: T },
      { role: 'notification', kind: 'artifact', parley_id: 'art_00000000000000a1', content: '📄 **Q3 plan**', timestamp: T + 5,
        artifact: { doc_id: docId, title: DOC.title, format: 'markdown', path: DOC.path } },
      { role: 'assistant', content: 'It is on the right. EARLIER-REPLY-MARK', parley_id: 'msg_ah_1', timestamp: T + 8 },
      { role: 'user', content: 'And the dashboard?', parley_id: 'umsg_ah_2', timestamp: T + 60 },
      { role: 'notification', kind: 'artifact', parley_id: 'art_00000000000000a2', content: '📄 **Launch dashboard**', timestamp: T + 65,
        artifact: { doc_id: htmlId, title: HTML.title, format: 'html', path: HTML.path } },
      { role: 'assistant', content: 'Opened the dashboard.', parley_id: 'msg_ah_2', timestamp: T + 68 },
      { role: 'notification', kind: 'artifact', parley_id: 'art_00000000000000a3', content: '🎙️ **Pricing review**', timestamp: T + 120,
        artifact: { doc_id: 'cafe0001', title: 'Pricing review', format: 'markdown', path: `/c/${CAP}/transcript.md`, source: 'capture', capture_id: CAP, live: false } },
      { role: 'notification', kind: 'artifact', parley_id: 'art_00000000000000a4', content: '📄 **Kitchen scan**', timestamp: T + 180,
        artifact: { doc_id: futureId, title: FUTURE.title, format: 'usdz-scene', path: FUTURE.path } },
      { role: 'assistant', content: 'That is everything. LATEST-REPLY-MARK', parley_id: 'msg_ah_3', timestamp: T + 200 },
    ],
  });
  mock.addCapture(CHAT, { id: CAP, title: 'Pricing review', transcript: '**redacted:** ARTIFACT-MEETING-MARK', transcript_path: `/c/${CAP}/transcript.md` });
}

const readerHas = (mark) => !!document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes(mark)
  || Array.from(document.querySelectorAll('#doc-drawer-body iframe')).some((f) => (f.getAttribute('srcdoc') || '').includes(mark));

// The reader's own rail tab toggles the drawer shut (doc-rail-tabs).
async function closeDrawer(page) {
  await page.evaluate(() => {
    if (document.body.classList.contains('pin-drawer-open')) document.querySelector('#doc-rail-tabs .doc-rail-tab[aria-selected="true"]')?.click();
  });
  await pollUntil(page, () => !document.body.classList.contains('pin-drawer-open'), null, { timeout: 4000, label: 'right drawer did not close' });
}

export default async function run({ page, log }) {
  await waitForReady(page);
  await pollUntil(page, () => /LATEST-REPLY-MARK/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 8000, label: 'history did not render' });

  // H1 — four cards, zero notification lines, in API order.
  const st = await pollUntil(page, () => {
    const rows = Array.from(document.querySelectorAll('#transcript .artifact-row'));
    if (rows.length !== 4) return null;
    const kids = Array.from(document.getElementById('transcript').children).filter((c) => c.getAttribute('data-key'));
    return {
      keys: rows.map((r) => r.getAttribute('data-key')),
      notifications: document.querySelectorAll('#transcript .line.notification').length,
      order: kids.map((c) => c.getAttribute('data-key')),
      chrome: rows.map((r) => ({
        line: r.classList.contains('line'),
        speaker: !!r.querySelector('.speaker'), ts: !!r.querySelector('.line-ts'), foot: !!r.querySelector('.msg-foot, .msg-actions, .line-caret'),
        title: r.querySelector('.artifact-card-title')?.textContent, sub: r.querySelector('.artifact-card-sub')?.textContent,
        icon: r.querySelector('.artifact-card-icon')?.dataset.icon, chevron: !!r.querySelector('.artifact-card-chevron'),
        live: r.classList.contains('is-live'), note: !!r.querySelector('.artifact-note'),
        button: r.querySelector('.artifact-card')?.tagName,
      })),
      text: document.getElementById('transcript').textContent,
    };
  }, null, { timeout: 8000, label: 'H1: expected 4 artifact cards' });
  assert(st.notifications === 0, `H1: artifact rows must not render as notification lines, got ${st.notifications}`);
  assert(!/🔔|artifact\b/i.test(st.text.replace(/ARTIFACT-[A-Z-]+/g, '')), 'H1: no "🔔 artifact" notification label anywhere');
  assert(JSON.stringify(st.keys) === JSON.stringify(['art_00000000000000a1', 'art_00000000000000a2', 'art_00000000000000a3', 'art_00000000000000a4']), `H1: card keys ${st.keys}`);
  const iDoc = st.order.indexOf('art_00000000000000a1');
  assert(st.order[iDoc - 1] === 'umsg_ah_1' && st.order[iDoc + 1] === 'msg_ah_1', `H1: the card sits between its user message and the reply, got ${st.order.slice(iDoc - 1, iDoc + 2)}`);
  for (const c of st.chrome) {
    assert(!c.line && !c.speaker && !c.ts && !c.foot, `H1: a card carries no bubble chrome: ${JSON.stringify(c)}`);
    assert(c.button === 'BUTTON' && c.chevron, `H6: card is a button with a chevron: ${JSON.stringify(c)}`);
  }
  assert(st.chrome[0].sub === 'Document' && st.chrome[0].icon === 'doc', `H6: markdown card: ${JSON.stringify(st.chrome[0])}`);
  assert(st.chrome[1].sub === 'Web page' && st.chrome[1].icon === 'html', `H6: html card: ${JSON.stringify(st.chrome[1])}`);
  assert(st.chrome[2].sub === 'Meeting transcript' && st.chrome[2].icon === 'meeting' && !st.chrome[2].live && !st.chrome[2].note, `H6: finished meeting card: ${JSON.stringify(st.chrome[2])}`);
  assert(st.chrome[3].sub === 'Document' && st.chrome[3].icon === 'doc' && st.chrome[3].title === 'Kitchen scan', `H5: unknown format → generic card: ${JSON.stringify(st.chrome[3])}`);
  log('H1/H5/H6 four cards, no notification chrome, in API order ✓');

  // H6 — tokens: control radius, raised surface distinct from the page.
  const look = await page.evaluate(() => {
    const card = document.querySelector('#transcript .artifact-card');
    const cs = getComputedStyle(card);
    const root = getComputedStyle(document.documentElement);
    return {
      radius: cs.borderRadius, want: root.getPropertyValue('--p-radius-control').trim(),
      bg: cs.backgroundColor, page: getComputedStyle(document.body).backgroundColor,
      tile: getComputedStyle(card.querySelector('.artifact-card-icon')).backgroundColor,
      width: card.getBoundingClientRect().width, transcript: document.getElementById('transcript').clientWidth,
    };
  });
  assert(look.radius === look.want, `H6: card radius ${look.radius} should be the control radius ${look.want}`);
  assert(look.bg !== look.page && look.tile !== look.bg, `H6: raised card on the page, icon tile on the card: ${JSON.stringify(look)}`);
  assert(look.width <= 420.5 && look.width <= look.transcript, `H6: card is at most 420px and fits the column: ${JSON.stringify(look)}`);

  // H2 — nothing was raised for these rows.
  const quiet = await page.evaluate(async () => {
    const act = await import('/build/notifications/activityStore.mjs');
    return {
      banner: !!document.getElementById('in-app-banner')?.classList.contains('visible'),
      chips: Array.from(document.querySelectorAll('#sessions-list .sess-unread-chip')).filter((c) => (c.textContent || '').trim() && c.offsetParent).length,
      activity: act.listActivity().length,
    };
  });
  assert(!quiet.banner && quiet.chips === 0 && quiet.activity === 0, `H2: cards raise no banner / badge / activity item: ${JSON.stringify(quiet)}`);
  log('H2 no banner, no unread chip, no Activity item ✓');
  await shot(page, 'cards-in-history');

  // H3 — pointer just before the last two cards: the divider goes above
  // the first MESSAGE after it, i.e. below both cards.
  await page.evaluate(async ([chat, ms]) => {
    const store = await import('/build/transcript/store.mjs');
    store.setUnreadFrom(chat, ms);
  }, [CHAT, (T + 100) * 1000]);
  const div = await pollUntil(page, () => {
    const d = document.querySelector('#transcript .unread-divider');
    if (!d) return null;
    return { count: document.querySelectorAll('#transcript .unread-divider').length, prev: d.previousElementSibling?.getAttribute('data-key'), next: d.nextElementSibling?.getAttribute('data-key') };
  }, null, { timeout: 4000, label: 'H3: no divider' });
  assert(div.count === 1 && div.prev === 'art_00000000000000a4' && div.next === 'msg_ah_3', `H3: the "New" divider must skip the cards and sit above the reply, got ${JSON.stringify(div)}`);
  await page.evaluate(async (chat) => { (await import('/build/transcript/store.mjs')).setUnreadFrom(chat, null); }, CHAT);
  log('H3 "New" divider is not anchored on a card ✓');

  // H4 — click opens the document in the reader.
  await page.click('#transcript .artifact-row[data-key="art_00000000000000a1"] .artifact-card');
  await pollUntil(page, readerHas, 'ARTIFACT-DOC-MARK', { timeout: 6000, label: 'H4: click did not open the document in the right drawer' });
  assert(await page.evaluate(() => document.body.classList.contains('pin-drawer-open')), 'H4: right drawer open');
  const title = await page.evaluate(() => document.querySelector('#doc-drawer-body .doc-drawer-title-text')?.textContent);
  assert(/Q3 plan/.test(title || ''), `H4: reader shows the card's document, got "${title}"`);
  log('H4 click → document in the right drawer ✓');
  await shot(page, 'drawer-opened-from-card');
  await closeDrawer(page);

  // … Enter on the focused card (html document).
  await page.focus('#transcript .artifact-row[data-key="art_00000000000000a2"] .artifact-card');
  await page.keyboard.press('Enter');
  await pollUntil(page, readerHas, 'ARTIFACT-HTML-MARK', { timeout: 6000, label: 'H4: Enter did not open the html document' });
  log('H4 Enter → html document ✓');
  await closeDrawer(page);

  // … a card whose document is ALREADY on the shelf re-opens the drawer on it.
  await page.click('#transcript .artifact-row[data-key="art_00000000000000a1"] .artifact-card');
  await pollUntil(page, () => document.body.classList.contains('pin-drawer-open') && /Q3 plan/.test(document.querySelector('#doc-drawer-body .doc-drawer-title-text')?.textContent || ''), null, { timeout: 6000, label: 'H4: shelved document did not come back to the front' });
  await closeDrawer(page);

  // … a meeting card opens its transcript.
  await page.click('#transcript .artifact-row[data-key="art_00000000000000a3"] .artifact-card');
  await pollUntil(page, readerHas, 'ARTIFACT-MEETING-MARK', { timeout: 6000, label: 'H4: meeting card did not open the transcript' });
  log('H4 meeting card → transcript ✓');
  await closeDrawer(page);

  // H5 — the unknown-format card opens too (rendered as text).
  await page.click('#transcript .artifact-row[data-key="art_00000000000000a4"] .artifact-card');
  await pollUntil(page, readerHas, 'ARTIFACT-FUTURE-MARK', { timeout: 6000, label: 'H5: unknown-format card did not open' });
  log('H5 unknown format opens as a generic document ✓');

  // Opening documents from cards wrote nothing into the transcript.
  const after = await page.evaluate(() => ({ cards: document.querySelectorAll('#transcript .artifact-row').length, notes: document.querySelectorAll('#transcript .line.notification').length }));
  assert(after.cards === 4 && after.notes === 0, `cards unchanged after opening: ${JSON.stringify(after)}`);
}
