// Artifact cards (docs/ARTIFACTS.md), LIVE from `doc_show`: the envelope
// carries `artifact_id` + `artifact_new`, and the card goes into the
// transcript from the envelope alone — no refetch.
//
//   L1  a live doc_show with artifact_new inserts EXACTLY ONE card, in
//       place: after what came before it, before the reply that follows
//   L2  the durable page that later carries the row takes the card over —
//       same DOM node, still exactly one
//   L3  a REPLAY of that envelope (and a replayed showing of another
//       card) adds no card and does not open the drawer
//   L4  artifact_new:false updates the card it names in place and adds
//       none for a card that is not loaded
//   L5  a showing in ANOTHER chat leaves the viewed transcript alone and
//       raises no banner / unread chip; opening that chat shows its card once
//   L6  a doc_show without artifact_id (an agent that keeps no cards)
//       makes no card; the document still opens

import { waitForReady, pollUntil, assert, openSidebar, clickRow } from './lib.mjs';

export const NAME = 'artifact-card-live';
export const DESCRIPTION = 'Live doc_show with artifact_new inserts exactly one transcript card (no refetch); replays add none and do not open the drawer; artifact_new:false updates in place; other chats and card-less agents are unaffected';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT = 'parley:artifact-live';
const BG = 'parley:artifact-live-bg';

export function MOCK_SETUP(mock) {
  const t0 = Date.now() / 1000 - 900;
  mock.addChat(BG, {
    title: 'Background chat', lastActiveAt: Date.now() - 60_000,
    messages: [{ role: 'user', content: 'BG-SEED-MARK', parley_id: 'umsg_al_bg', timestamp: t0 }],
  });
  mock.addChat(CHAT, {
    title: 'Live cards', lastActiveAt: Date.now() - 1000,
    messages: [
      { role: 'user', content: 'hello', parley_id: 'umsg_al_1', timestamp: t0 + 10 },
      { role: 'assistant', content: 'LIVE-SEED-MARK', parley_id: 'msg_al_1', timestamp: t0 + 20 },
    ],
  });
}

const cardState = () => {
  const rows = Array.from(document.querySelectorAll('#transcript .artifact-row'));
  return {
    keys: rows.map((r) => r.getAttribute('data-key')),
    titles: rows.map((r) => r.querySelector('.artifact-card-title')?.textContent),
    order: Array.from(document.getElementById('transcript').children).map((c) => c.getAttribute('data-key')).filter(Boolean),
    notifications: document.querySelectorAll('#transcript .line.notification').length,
    drawerOpen: document.body.classList.contains('pin-drawer-open'),
  };
};
const messageFetches = (page, chat) => {
  const seen = [];
  page.on('request', (r) => { if (r.url().includes(`/sessions/${encodeURIComponent(chat)}/messages`)) seen.push(r.url()); });
  return seen;
};
async function closeDrawer(page) {
  await page.evaluate(() => {
    if (document.body.classList.contains('pin-drawer-open')) document.querySelector('#doc-rail-tabs .doc-rail-tab[aria-selected="true"]')?.click();
  });
  await pollUntil(page, () => !document.body.classList.contains('pin-drawer-open'), null, { timeout: 4000, label: 'right drawer did not close' });
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await pollUntil(page, () => /LIVE-SEED-MARK/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 8000, label: 'seed did not render' });
  const fetches = messageFetches(page, CHAT);

  // L1 — the showing arrives mid-conversation, then the reply.
  const show = {
    type: 'doc_show', chat_id: CHAT, title: 'Q3 plan', format: 'markdown', path: '/w/q3-live.md',
    content: '# Q3\n\nLIVE-DOC-MARK', displayed_at: Date.now(), artifact_id: 'art_00000000000001a1', artifact_new: true,
  };
  const fetchesBefore = fetches.length;
  mock.pushEnvelope(show);
  const first = await pollUntil(page, () => {
    const rows = document.querySelectorAll('#transcript .artifact-row');
    if (rows.length !== 1) return null;
    rows[0].__liveMark = 'same-node';
    return true;
  }, null, { timeout: 6000, label: 'L1: the live showing did not insert a card' });
  assert(first, 'L1 card');
  assert(fetches.length === fetchesBefore, `L1: the card must come from the envelope, not a refetch (${fetches.slice(fetchesBefore)})`);
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes('LIVE-DOC-MARK'), null, { timeout: 6000, label: 'L1: the live showing still opens the document' });
  mock.pushReply(CHAT, 'Here it is. LIVE-REPLY-MARK', 'msg_al_2');
  await pollUntil(page, () => /LIVE-REPLY-MARK/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 6000, label: 'reply did not render' });
  let st = await page.evaluate(cardState);
  assert(st.keys.length === 1 && st.keys[0] === 'art_00000000000001a1' && st.notifications === 0, `L1: exactly one card, no notification line: ${JSON.stringify(st)}`);
  assert(JSON.stringify(st.order.slice(-3)) === JSON.stringify(['msg_al_1', 'art_00000000000001a1', 'msg_al_2']), `L1: the card sits before the reply that follows it: ${st.order}`);
  log('L1 live doc_show → exactly one card, before the reply, no refetch ✓');

  // L2 — the post-reply durable refresh carries the row: durable owns it.
  await pollUntil(page, async () => {
    const store = await import('/build/transcript/store.mjs');
    const s = store.getState('parley:artifact-live');
    return s.durable.some((d) => d.parley_id === 'art_00000000000001a1') && !s.inflight.some((e) => e.type === 'doc_show');
  }, null, { timeout: 8000, label: 'L2: the durable page never took the card over' });
  st = await page.evaluate(cardState);
  const sameNode = await page.evaluate(() => document.querySelector('#transcript .artifact-row')?.__liveMark === 'same-node');
  assert(st.keys.length === 1 && sameNode, `L2: one card, same DOM node after the durable page landed: ${JSON.stringify(st)} sameNode=${sameNode}`);
  assert(JSON.stringify(st.order.slice(-3)) === JSON.stringify(['msg_al_1', 'art_00000000000001a1', 'msg_al_2']), `L2: order kept: ${st.order}`);
  log('L2 durable page takes the card over — same node, still one ✓');

  // L3 — replays.
  await closeDrawer(page);
  mock.pushEnvelope({ ...show, _replay: true });
  mock.pushEnvelope({ ...show, _replay: true, title: 'Never shown here', path: '/w/replayed.md', artifact_id: 'art_00000000000001a9', content: 'REPLAYED-DOC' });
  mock.pushReply(CHAT, 'AFTER-REPLAY-MARK', 'msg_al_3');
  await pollUntil(page, () => /AFTER-REPLAY-MARK/.test(document.getElementById('transcript')?.textContent || ''), null, { timeout: 6000, label: 'post-replay marker did not render' });
  // The replayed doc reached the shelf (replays still SET the doc) — proof
  // the envelopes were processed before we look.
  await pollUntil(page, async () => (await import('/build/rightDrawer/docStore.mjs')).listDocs().some((d) => d.title === 'Never shown here'), null, { timeout: 6000, label: 'L3: replayed envelope was not processed' });
  st = await page.evaluate(cardState);
  assert(st.keys.length === 1 && st.keys[0] === 'art_00000000000001a1', `L3: a replay must add no card: ${JSON.stringify(st.keys)}`);
  assert(!st.drawerOpen, 'L3: a replay must not open the drawer');
  log('L3 replays add no card and do not open the drawer ✓');

  // L4 — an update for the card we hold; an update for one we do not.
  mock.pushEnvelope({ ...show, artifact_new: false, title: 'Q3 plan (v2)', content: '# Q3 v2', displayed_at: Date.now() });
  await pollUntil(page, () => document.querySelector('#transcript .artifact-row .artifact-card-title')?.textContent === 'Q3 plan (v2)', null, { timeout: 6000, label: 'L4: artifact_new:false did not update the card title' });
  mock.pushEnvelope({ ...show, artifact_new: false, title: 'Far up the chat', path: '/w/far.md', artifact_id: 'art_00000000000001b0', content: 'FAR-DOC-MARK' });
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes('FAR-DOC-MARK'), null, { timeout: 6000, label: 'L4: second update not processed' });
  st = await page.evaluate(cardState);
  const still = await page.evaluate(() => document.querySelector('#transcript .artifact-row')?.__liveMark === 'same-node');
  assert(st.keys.length === 1 && still, `L4: updated in place, none added for an unloaded card: ${JSON.stringify(st.keys)} sameNode=${still}`);
  log('L4 artifact_new:false updates in place; unknown card ignored ✓');

  // L5 — a showing in another chat.
  mock.pushEnvelope({
    type: 'doc_show', chat_id: BG, title: 'Background doc', format: 'markdown', path: '/w/bg.md',
    content: 'BG-DOC-MARK', displayed_at: Date.now(), artifact_id: 'art_00000000000001c0', artifact_new: true,
  });
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes('BG-DOC-MARK'), null, { timeout: 6000, label: 'L5: background showing not processed' });
  st = await page.evaluate(cardState);
  const quiet = await page.evaluate((bg) => ({
    banner: !!document.getElementById('in-app-banner')?.classList.contains('visible'),
    chip: (document.querySelector(`#sessions-list li[data-chat-id="${CSS.escape(bg)}"] .sess-unread-chip`)?.textContent || '').trim(),
  }), BG);
  assert(st.keys.length === 1, `L5: another chat's card must not appear here: ${JSON.stringify(st.keys)}`);
  assert(!quiet.banner && !quiet.chip, `L5: a card raises no banner / unread chip: ${JSON.stringify(quiet)}`);
  await openSidebar(page);
  await clickRow(page, BG);
  await pollUntil(page, () => /BG-SEED-MARK/.test(document.getElementById('transcript')?.textContent || '')
    && document.querySelectorAll('#transcript .artifact-row[data-key="art_00000000000001c0"]').length === 1, null, { timeout: 8000, label: 'L5: the other chat did not show its card' });
  // Let the server page settle on top of the live copy, then count again.
  await pollUntil(page, async () => {
    const store = await import('/build/transcript/store.mjs');
    const s = store.getState('parley:artifact-live-bg');
    return s.durable.some((d) => d.parley_id === 'art_00000000000001c0') && !s.inflight.some((e) => e.type === 'doc_show');
  }, null, { timeout: 8000, label: 'L5: durable page never carried the background card' });
  st = await page.evaluate(cardState);
  assert(st.keys.length === 1 && st.keys[0] === 'art_00000000000001c0', `L5: exactly one card in the other chat: ${JSON.stringify(st.keys)}`);
  log('L5 other chat: nothing here, no banner/badge, one card there ✓');

  // L6 — no artifact_id: no card.
  mock.pushEnvelope({ type: 'doc_show', chat_id: BG, title: 'Cardless', format: 'markdown', path: '/w/cardless.md', content: 'CARDLESS-DOC-MARK', displayed_at: Date.now() });
  await pollUntil(page, () => !!document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes('CARDLESS-DOC-MARK'), null, { timeout: 6000, label: 'L6: card-less showing did not open the document' });
  st = await page.evaluate(cardState);
  assert(st.keys.length === 1, `L6: a doc_show without artifact_id makes no card: ${JSON.stringify(st.keys)}`);
  log('L6 card-less agent: document opens, no card ✓');
}
