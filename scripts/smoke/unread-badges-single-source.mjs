// THE badge invariant (regression: badge counts disagreed):
//
//   OS app badge  ≡  totalUnreadCount()  ≡  Σ unreadFor(chat)  ≡  Σ visible row chips  ≡  Unread lens chip
//
// Enforced structurally: totalUnread() is DEFINED as the sum of the
// same per-chat accessor the row chips render (badge.ts), the server
// force-includes unread chats in the sessions window, and the sidebar
// sorts unread rows to the top of the unpinned region so every badge
// unit has a VISIBLE chip. This smoke seeds the exact divergence shapes
// from the regression:
//   - an unread chat DEEP in the recency order (was: below the fold,
//     counted by the badge, invisible in the sidebar)
//   - a marked-unread chat with no new messages (was: counted by the
//     badge total but chip-less — two formulas over one map)

import { waitForReady, pollUntil } from './lib.mjs';

export const NAME = 'unread-badges-single-source';
export const DESCRIPTION = 'App badge ≡ Σ row chips by construction: single accessor, unread-first ordering, no below-the-fold unreads';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  const now = Date.now();
  // 8 read chats, newest first…
  for (let i = 0; i < 8; i++) {
    mock.addChat(`mock-read-${i}`, {
      title: `Read chat ${i}`,
      messages: [{ role: 'user', content: 'x', parley_id: `u_r${i}`, timestamp: now / 1000 - 100 - i }],
      lastActiveAt: now - 10_000 - i * 1000,
    });
  }
  // …an UNREAD chat parked at the very BOTTOM of the recency order…
  mock.addChat('mock-unread-old', {
    title: 'Old unread chat',
    messages: [{ role: 'user', content: 'y', parley_id: 'u_old', timestamp: now / 1000 - 9999 }],
    lastActiveAt: now - 9_000_000,
  });
  // 3 messages, so the Unread chip's MESSAGE total (4) differs from the
  // number of unread chats (2) — the chip must show the former.
  mock.setUnread('mock-unread-old', 3);
  // …and a MARKED-unread chat with zero new messages.
  mock.addChat('mock-marked', {
    title: 'Marked chat',
    messages: [{ role: 'user', content: 'z', parley_id: 'u_m', timestamp: now / 1000 - 5000 }],
    lastActiveAt: now - 5_000_000,
  });
  mock.setMarkedUnread('mock-marked', true);
}

export default async function run({ page, log }) {
  await waitForReady(page);

  // Let the badge store hydrate from /unread.
  await pollUntil(page, async () => {
    const badge = await import('/build/notifications/badge.mjs');
    return badge.totalUnreadCount() >= 4;
  }, null, { timeout: 10_000, polling: 200, label: 'badge store never hydrated 4 unreads from /unread' });

  const state = await page.evaluate(async () => {
    const badge = await import('/build/notifications/badge.mjs');
    const rows = [...document.querySelectorAll('#sessions-list li[data-chat-id]')];
    const chips = rows
      .map((li) => ({
        id: li.dataset.chatId,
        chip: Number(li.querySelector('.sess-unread-chip')?.textContent || 0),
        index: rows.indexOf(li),
        pinned: li.dataset.pinned === '1',
      }))
      .filter((r) => r.chip > 0);
    return {
      total: badge.totalUnreadCount(),
      perAccessor: rows.map((li) => badge.unreadFor(li.dataset.chatId)).reduce((a, b) => a + b, 0),
      chipSum: chips.reduce((a, c) => a + c.chip, 0),
      chips,
      rowCount: rows.length,
      firstUnpinnedIds: rows.filter((li) => li.dataset.pinned !== '1').slice(0, 2).map((li) => li.dataset.chatId),
    };
  });

  // The invariant, all three ways.
  if (state.total !== 4) throw new Error(`expected badge total 4, got ${state.total}`);
  if (state.chipSum !== state.total) {
    throw new Error(`chip sum (${state.chipSum}) must equal badge total (${state.total}) — divergence regression: ${JSON.stringify(state.chips)}`);
  }
  if (state.perAccessor !== state.total) {
    throw new Error(`Σ unreadFor over rendered rows (${state.perAccessor}) must equal total (${state.total})`);
  }
  log(`badge total == Σ chips == Σ accessor == ${state.total}`);

  // Recency order is kept (2026-10-20: no unread-first hoisting) — the
  // deep unread rows sit at the bottom. Nothing counted is unreachable:
  // the Unread chip shows the badge's number (messages, 2026-12-30 — not
  // the 2 chats) and lists exactly those rows.
  const ids = state.chips.map((c) => c.id);
  if (state.firstUnpinnedIds.some((id) => ids.includes(id))) {
    throw new Error(`unread rows must keep their recency position, got leaders: ${state.firstUnpinnedIds.join(', ')}`);
  }
  await pollUntil(page, (want) => document.querySelector('#sess-lens .sess-lens-chip[data-lens="unread"] .sess-lens-count')?.textContent === want,
    String(state.total), { timeout: 5_000, label: `Unread chip never showed the badge total ${state.total} (it counts messages, not chats)` });
  await page.evaluate(() => {
    document.body.classList.add('sidebar-expanded');
    document.querySelector('#sess-lens .sess-lens-chip[data-lens="unread"]').click();
  });
  await pollUntil(page, () => {
    const rows = [...document.querySelectorAll('#sessions-list li[data-chat-id]')].map((li) => li.dataset.chatId);
    return rows.length === 2 && rows.includes('mock-unread-old') && rows.includes('mock-marked');
  }, null, { timeout: 5_000, label: 'Unread chip did not list exactly the two unread chats' });
  log('recency order kept; Unread chip (4 = badge) lists the deep-recency + marked-only rows');
}
