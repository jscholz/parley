import { waitForReady, resetServerSettings, pollUntil } from './lib.mjs';
import { installFakePeer, dcRecv, assertMuteToggle } from './lib-callround.mjs';

export const NAME = 'agent-presence';
export const DESCRIPTION = 'One resizable audio/video window for a Realtime call and an invited meeting agent';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } });
  mock.addChat('presence-seed', { title: 'Seed', messages: [], lastActiveAt: Date.now() });
}

export default async function run({ page }) {
  await installFakePeer(page);
  await resetServerSettings(page, { realtime: true, tts: true });
  await waitForReady(page);
  await page.evaluate(() => {
    localStorage.setItem('parley.callStyle.v2', 'realtime');
    localStorage.setItem('parley.liveCamera', '0');
    window.dispatchEvent(new CustomEvent('parley:settings-changed'));
  });
  await page.click('#btn-call');
  await pollUntil(page, () => !!window.__TEST_FAKE_PC__);
  await page.evaluate(() => window.__TEST_FAKE_PC__._setConnectionState('connected'));
  await dcRecv(page, { type: 'live-recording', state: 'on' });
  await page.waitForSelector('#agent-presence[data-state=connecting]:visible');
  await dcRecv(page, { type: 'live-state', state: 'ready' });
  await pollUntil(page, () => {
    window.tile = document.querySelector('#agent-presence.minimized[data-content=audio][data-state=listening]');
    return window.tile?.offsetWidth && !document.querySelector('#call-pill, #live-call-panel, #self-view')
      && document.querySelector('#btn-call[aria-label="End the call"] [data-icon=hang-up]')?.getBoundingClientRect().width > 0;
  });
  const toggle = page.locator('.presence-toggle');
  const expanded = value => pollUntil(page, v => window.tile.querySelector('button').getAttribute('aria-expanded') === String(v), value);
  await toggle.click();
  await expanded(true);
  await toggle.press('Space');
  await expanded(false);
  await toggle.press('Enter');
  await expanded(true);
  await dcRecv(page, { type: 'live-delegation', state: 'started' });
  await pollUntil(page, () => window.tile.dataset.state === 'working');
  await dcRecv(page, { type: 'live-delegation', state: 'completed' });
  await pollUntil(page, () => window.tile.dataset.state === 'listening');
  await page.click('.live-cam-btn');
  await pollUntil(page, () => window.tile.isConnected && window.tile.dataset.content === 'camera'
    && window.tile.querySelector('video').videoWidth > 0);
  await pollUntil(page, () => window.tile.dataset.sending === 'on');
  // Turning the camera off repaints its own button mid-click: the tile
  // must stay expanded (it used to collapse — the click's target was gone
  // before it bubbled to the tile).
  await page.click('.live-cam-btn');
  await pollUntil(page, () => window.tile.dataset.content === 'audio');
  await page.waitForTimeout(200);
  await expanded(true);
  await page.click('.live-cam-btn');
  await pollUntil(page, () => window.tile.dataset.content === 'camera' && window.tile.dataset.sending === 'on');
  // The composer mic is the call's mute button.
  await assertMuteToggle(page, { label: 'presence call' });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.fill('#composer-input', 'Typed in a call');
  await pollUntil(page, () => document.querySelector('#composer-send').offsetWidth && document.querySelector('#btn-call').offsetWidth);
  await pollUntil(page, () => window.tile.getBoundingClientRect().bottom < document.querySelector('.composer').getBoundingClientRect().top
    && document.querySelector('#composer-send').getBoundingClientRect().right <= innerWidth);
  await page.click('#composer-send');
  await pollUntil(page, () => !document.querySelector('#composer-input').value && document.querySelector('#btn-call.hang-up')?.offsetWidth);
  await page.click('#btn-call');
  await pollUntil(page, () => window.tile.hidden && !document.querySelector('#btn-call').classList.contains('active')
    && document.querySelector('#btn-call:not(.hang-up)')?.offsetWidth);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.click('#btn-new-chat-header');
  await page.click('#meeting-options');
  await page.click('#meeting-agent > button');
  await page.click('#meeting-agent [data-value=addressed]');
  await page.keyboard.press('Escape');
  await page.click('#empty-chat-record');
  await pollUntil(page, () => window.tile.matches('[data-meeting=true][data-content=audio]:not(.minimized)')
    && window.tile.offsetWidth && !!window.__TEST_DC__?.onopen);
  await page.evaluate(() => window.__TEST_DC__.onopen());
  await pollUntil(page, () => window.tile.dataset.state === 'listening');
  await page.click('#capture-pill-stop');
  await pollUntil(page, () => window.tile.hidden);
}
