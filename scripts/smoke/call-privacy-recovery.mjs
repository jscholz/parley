import assert from 'node:assert/strict';
import { waitForReady } from './lib.mjs';

export const NAME = 'call-privacy-recovery';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const DESCRIPTION = 'A synced Off the record can always be switched off';

export default async function run({ page, mock }) {
  for (const [live, advanced] of [[false, false], [false, true], [true, false]]) {
    mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live } } });
    mock.seedUserSetting('callOffRecord', true);
    await waitForReady(page);
    await page.waitForSelector('[data-call-private][aria-checked=true]', { state: 'attached' });
    await page.evaluate(on => {
      const toggle = document.getElementById('settings-advanced-toggle');
      if (toggle.checked !== on) toggle.click();
    }, advanced);
    await page.click('#btn-call-mode');
    const saved = page.waitForResponse(r => r.url().endsWith('/prefs/callOffRecord') && r.request().method() === 'PUT');
    await page.click('[data-call-private][aria-checked=true]');
    assert.ok((await saved).ok());
    assert.equal(await page.evaluate(async () => (await import('/build/settings.mjs')).get().callOffRecord), false);
  }
}
