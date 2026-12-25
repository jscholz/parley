// A recording made before the "mark this moment" button was removed
// (2026-12-25) still opens: its manifest carries `marks` and its transcript
// carries `**[MARK m:ss]**` rows. The reader renders them without a page
// error, the player strip appears for the finished capture, and seeking
// from a turn's time still works with a mark row in between.

import assert from 'node:assert/strict';
import { waitForReady } from './lib.mjs';

export const NAME = 'capture-legacy-marks-render';
export const DESCRIPTION = 'A finished capture made before the mark button was removed (marks in its manifest and transcript) opens and plays without errors';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT_ID = 'mock-legacy-marks-chat';
const CAP = 'cap_1766000000000_abcdef';

export function MOCK_SETUP(mock) {
  const t0 = Date.now() / 1000 - 600;
  mock.addChat(CHAT_ID, {
    title: 'Legacy marks',
    messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_legacy_marks', timestamp: t0 }],
    lastActiveAt: Date.now() - 1000,
  });
  mock.addCapture(CHAT_ID, { id: CAP, status: 'complete', marks: [{ t_ms: 50_000 }, { t_ms: 95_000 }] });
}

export default async function run({ page, log, mock }) {
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await waitForReady(page);
  assert.deepEqual(mock.getCaptures().find(c => c.id === CAP)?.marks, [{ t_ms: 50_000 }, { t_ms: 95_000 }]);

  const content = [
    '# Old meeting',
    '_Recorded 2026-12-18 08:40 · 2:00 · diarized (2 speakers)_',
    '**Speaker 1** [0:00]: Welcome everyone.',
    '**Speaker 2** [0:40]: The build is ready.',
    '**[MARK 0:50]**',
    '**Speaker 1** [1:02]: I will run the checks.',
    '**[MARK 1:35]**',
  ].join('\n\n');
  mock.pushEnvelope({
    type: 'doc_show', chat_id: CHAT_ID, format: 'markdown',
    started_at: Date.UTC(2026, 11, 18, 8, 40),
    path: '/w/legacy/transcript.md', source: 'capture', capture_id: CAP,
    title: 'Old meeting', content, displayed_at: Date.now(),
  });
  const reader = page.locator('#doc-drawer-body .meeting-transcript');
  await page.waitForFunction(
    () => document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes('run the checks'),
    null, { timeout: 8000, polling: 50 },
  );
  assert.equal(await reader.locator('.meeting-speaker').count(), 3, 'all three turns render');
  const text = await reader.textContent();
  assert.ok(text.includes('The build is ready.') && text.includes('Welcome everyone.'), 'turn text renders');
  await page.waitForFunction(() => !!document.querySelector('.doc-player-strip .doc-player-audio'), null, { timeout: 8000, polling: 50 });
  await reader.locator('.meeting-time').last().click();
  await page.waitForFunction(() => document.querySelector('.doc-player-audio')?.currentTime === 62, null, { timeout: 4000, polling: 50 });
  await page.screenshot({ animations: 'disabled', path: '.smoke-shards/legacy-marks.png' }).catch(() => {});
  assert.deepEqual(errors, [], `page errors while opening a capture with legacy marks: ${errors.join(' | ')}`);
  log('legacy-marked capture: transcript renders, player strip present, seek works, no page errors');
}
