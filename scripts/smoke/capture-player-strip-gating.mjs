// Player-strip gating (field bug 2026-07-09): playback audio exists
// only once a capture is TERMINAL — the endpoint 409s while live, and
// the native <audio> controls rendered that as a scary "Error" inside
// the live transcript. The strip must not render for live capture
// docs, and must appear when the finished push (no "(live)" suffix)
// refreshes the same shelf entry.

import assert from 'node:assert/strict';
import { waitForReady } from './lib.mjs';

export const NAME = 'capture-player-strip-gating';
export const DESCRIPTION = 'Doc reader: no player strip on live capture docs; strip appears once the capture finishes';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CHAT_ID = 'mock-strip-gate-chat';

export function MOCK_SETUP(mock) {
  const t0 = Date.now() / 1000 - 60;
  mock.addChat(CHAT_ID, {
    title: 'Strip gate',
    messages: [{ role: 'user', content: 'seed', parley_id: 'umsg_strip_seed', timestamp: t0 }],
    lastActiveAt: Date.now() - 1000,
  });
  // The live doc push below claims a RECORDING capture — the manifest
  // must agree, or the stale-doc reconcile (doc panel open triggers a
  // sweep; field fix 2026-08-26) would see terminal/404 and heal or
  // remove the doc mid-assertion. A live-titled doc whose capture is
  // genuinely recording must be left alone — this smoke now proves that
  // implicitly too.
  mock.addCapture(CHAT_ID, { id: 'cap_1_abcdef', status: 'recording', endedAt: null });
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);

  const base = {
    type: 'doc_show', chat_id: CHAT_ID, format: 'markdown',
    started_at: Date.UTC(2026, 11, 22, 8, 40),
    path: '/w/capg/transcript.md', source: 'capture', capture_id: 'cap_1_abcdef',
  };

  const transcript = (phase, name = '') => [
    '# Meeting gate', phase === 'live' ? '_Live transcript — recording in progress._' : '_Recorded 2026-12-22 08:40 · 2:00 · diarized (3 speakers)_',
    `**${name ? name + ' (Speaker 1)' : 'Speaker 1'}** [0:00]: ${phase} words. Welcome everyone. Let’s begin. Who has an update?`,
    `**${name ? name + ' (Speaker 1)' : 'Speaker 1'}** [0:08]: We have ten minutes.`,
    '**Maya (Speaker 2)** [0:12]: The build is ready.',
    '**Atlas (Agent)** [0:25]: I’ll check the calendar.',
    '**Atlas (Agent)** [0:32]: Thursday is (cut off)',
    '**Speaker 3** [1:02]: I’ll run the checks.',
    ...(phase === 'live' ? ['**[+1:05]** Thank you.'] : []),
  ].join('\n\n');
  const reader = page.locator('#doc-drawer-body .meeting-transcript');
  async function check(phase) {
    const live = phase === 'live';
    assert.equal(await reader.locator('.meeting-bubble').count(), live ? 8 : 7);
    assert.equal(await reader.locator('.meeting-speaker').count(), live ? 5 : 4);
    assert.equal(await reader.locator('.meeting-bubble.pending').count(), live ? 1 : 0);
    assert.deepEqual(await reader.locator('.meeting-time').evaluateAll(nodes => nodes.map(n => n.dataset.seek)), ['0:00', '1:02']);
    assert.deepEqual(await reader.locator('.meeting-speaker').allTextContents(),
      ['Speaker 1', 'Maya', 'Atlas', 'Speaker 3', ...(live ? ['Unknown speaker'] : [])]);
    if (live) assert.match(await reader.locator('.meeting-time').first().textContent(), /^\d\d:\d\d$/);
    const colors = await reader.locator('.meeting-speaker').evaluateAll(nodes => nodes.map(n => getComputedStyle(n).color));
    assert.equal(new Set(colors).size, colors.length);
    await page.screenshot({ animations: 'disabled', path: `/tmp/transcript-compact-${phase}.png` });
    await page.screenshot({ animations: 'disabled', path: `.smoke-shards/transcript-${phase}.png` });
  }

  // LIVE push → glyph red, NO player strip.
  mock.pushEnvelope({
    ...base,
    title: 'Meeting gate (live)',
    content: transcript('live'),
    displayed_at: Date.now(),
  });
  await page.waitForFunction(
    () => document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes('live words'),
    null, { timeout: 6000, polling: 50 },
  );
  await check('live');
  const liveStrip = await page.evaluate(() => !!document.querySelector('.doc-player-strip'));
  if (liveStrip) throw new Error('player strip must NOT render on a live capture doc (endpoint 409s → visible "Error")');
  const liveGlyph = await page.evaluate(() => !!document.querySelector('.doc-capture-glyph.live'));
  if (!liveGlyph) throw new Error('live capture doc should carry the red record glyph');
  log('live doc: glyph red, no player strip');

  // FINISHED push (same path → same shelf entry, title loses the
  // suffix) → strip appears.
  mock.pushEnvelope({
    ...base,
    title: 'Meeting gate',
    content: transcript('final'),
    displayed_at: Date.now(),
  });
  await page.waitForFunction(
    () => document.querySelector('#doc-drawer-body .doc-drawer-content')?.textContent?.includes('final words'),
    null, { timeout: 6000, polling: 50 },
  );
  await check('final');
  await reader.locator('.meeting-time').last().click();
  assert.equal(await page.locator('.doc-player-audio').evaluate(a => a.currentTime), 62);
  await page.route('**/api/parley/captures/cap_1_abcdef', route => route.request().method() === 'PATCH'
    ? route.fulfill({ json: {} }) : route.fallback());

  const patch = page.waitForRequest(r => r.method() === 'PATCH' && r.url().endsWith('/cap_1_abcdef'));
  await reader.locator('.doc-speaker').first().click();
  await page.fill('.meeting-rename input', 'Alex');
  await page.click('.meeting-rename button[value=save]');
  assert.deepEqual((await patch).postDataJSON(), { speaker_names: { 1: 'Alex' } });
  mock.pushEnvelope({ ...base, title: 'Meeting gate', content: transcript('final', 'Alex'), displayed_at: Date.now() });
  await reader.locator('.doc-speaker:text-is("Alex")').waitFor();
  const owner = page.waitForRequest(r => r.method() === 'PATCH' && r.url().endsWith('/cap_1_abcdef'));
  await reader.locator('.doc-speaker').first().click();
  await page.click('.meeting-rename button[value=me]');
  assert.deepEqual((await owner).postDataJSON(), { speaker_names: { 1: 'You' } });
  mock.pushEnvelope({ ...base, title: 'Meeting gate', content: transcript('final', 'You'), displayed_at: Date.now() });
  await reader.locator('.doc-speaker:text-is("You")').waitFor();
  const doneStrip = await page.evaluate(() => ({
    strip: !!document.querySelector('.doc-player-strip'),
    audio: !!document.querySelector('.doc-player-audio'),
    destructive: [...document.querySelectorAll('.doc-drawer-menu .danger')].map(b => b.dataset.action),
    recording: document.querySelector('[data-action="download-recording"]')?.textContent.trim(),
    liveGlyph: !!document.querySelector('.doc-capture-glyph.live'),
  }));
  if (!doneStrip.strip || !doneStrip.audio) throw new Error('finished capture doc must render the player strip');
  assert.deepEqual(doneStrip.destructive, ['delete-meeting']);
  assert.equal(doneStrip.recording, 'Download recording');
  if (doneStrip.liveGlyph) throw new Error('glyph must drop the live state once finished');
  // Shelf-size observable is the rail tab strip now (the reader's
  // `‹ All artifacts (n)` breadcrumb was removed 2026-08-26).
  const count = await page.evaluate(() => document.querySelectorAll('#doc-rail-tabs .doc-rail-tab').length);
  if (count !== 1) throw new Error(`finished push must refresh in place, not duplicate: ${count} rail tabs`);
  await page.route('**/cap_1_abcdef/discard', route => route.fulfill({ json: {} }));
  await page.click('.doc-drawer-more');
  let confirmation;
  page.once('dialog', d => { confirmation = d.message(); return d.accept(); });
  const discard = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/cap_1_abcdef/discard'));
  await page.click('[data-action="delete-meeting"]');
  await discard;
  assert.match(confirmation, /transcript, recording and camera frames.*Recently Deleted/);
  await reader.waitFor({ state: 'detached' });
  log('finished doc: recording download and restorable meeting deletion');
}
