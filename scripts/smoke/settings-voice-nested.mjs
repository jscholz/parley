import { waitForReady } from './lib.mjs';
import { writeFile } from 'node:fs/promises';

export const NAME = 'settings-voice-nested';
export const DESCRIPTION = 'Voice details restore focus, reflect vocabulary edits and unwind one level per Escape';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  mock.setSetup({ needs_setup: false, speech: { connected: true } });
  mock.seedUserSetting('stt_keyterms', Array.from({ length: 40 }, (_, i) => `Sample-${i + 1}`));
}

export default async function run({ page }) {
  const dir = process.env.SMOKE_SHOTS;
  const cdp = dir && await page.context().newCDPSession(page);
  const visible = selector => page.waitForSelector(selector, { timeout: 5000 });
  const count = n => page.waitForFunction(n => document.querySelector('#vocabulary-value').textContent === n + ' terms', n);
  for (const width of dir ? [1440, 390] : [390]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await waitForReady(page);
    if (cdp) await cdp.send('Emulation.setDeviceMetricsOverride', {
      width, height: width === 390 ? 844 : 900, deviceScaleFactor: 2, mobile: false,
    });
    const shot = async (name, theme = 'dark') => {
      if (!dir) return;
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await writeFile(`${dir}/${width}-${name}-${theme}.png`, Buffer.from(data, 'base64'));
    };
    await page.evaluate(() => document.getElementById('sb-settings').click());
    await page.click('.settings-nav-btn[data-target="voice"]');
    await page.evaluate(() => {
      const toggle = document.querySelector('#settings-advanced-toggle');
      if (!toggle.checked) toggle.click();
    });
    await count(40);
    await visible('#speech-to-text-value:text-is("Deepgram")');
    await page.locator('#set-mic').evaluate(el => el.closest('.row').previousElementSibling.scrollIntoView({ block: 'start' }));
    await shot('voice');
    if (width === 1440) await shot('voice', 'light');
    await page.click('#speech-to-text-open');
    await visible('#set-streaming-engine');
    await visible('#settings-back:focus');
    await shot('speech');
    await page.click('#settings-back');
    await visible('#speech-to-text-open:focus');
    await page.click('#vocabulary-open');
    await visible('#set-stt-keyterms');
    await shot('vocabulary');
    await page.fill('#set-stt-keyterms', 'Sample-41');
    await page.press('#set-stt-keyterms', 'Enter');
    await page.click('#settings-back');
    await visible('#vocabulary-open:focus');
    await count(41);
    await page.click('#vocabulary-open');
    await page.click('#keyterms-chips .kt-chip:last-child button');
    await count(40);
    await page.keyboard.press('Escape');
    await visible('#vocabulary-open:focus');
    if (width === 390) {
      await page.keyboard.press('Escape');
      await visible('.settings-nav-btn[data-target="voice"]:focus');
    }
    await page.keyboard.press('Escape');
    await page.waitForSelector('#settings.on', { state: 'detached' });

    await page.evaluate(async () => (await import('/build/settings.mjs')).openSettingsTo('set-streaming-engine'));
    await visible('#set-streaming-engine');
    await page.click('#settings-back');
    if (width === 390) await page.click('#settings-back');
    await page.fill('#settings-search', 'STT keyterms');
    await page.click('#vocabulary-open');
    await visible('#set-stt-keyterms');
    await page.click('#settings-close');
    await page.waitForSelector('#settings.on', { state: 'detached' });
  }
}
