import { waitForReady, pollUntil } from './lib.mjs';
import { installMeetingPeer } from './capture-meeting-live.mjs';

export const NAME = 'capture-meeting-options';
export const DESCRIPTION = 'Composer meeting options dismiss without recording and start video with a freely speaking agent';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  mock.seedUserSetting('agentName', '');
  mock.addChat('options', { title: 'Planning', messages: [{ role: 'user', content: 'Planning', parley_id: 'plan', timestamp: Date.now() }], lastActiveAt: Date.now() });
}

export default async function run({ page }) {
  await waitForReady(page);
  await installMeetingPeer(page);
  await page.route('**/api/rtc/offer', route =>
    route.fulfill({ json: { type: 'answer', sdp: 'mock', peer_id: 'meeting' } }));
  await page.route('**/api/rtc/close', route => route.fulfill({ json: {} }));
  const idle = () => pollUntil(page, async () => {
    const state = (await import('/build/capture/recorder.mjs')).getCaptureState();
    return !state.active && state.phase !== 'starting';
  });
  const open = async () => {
    await page.click('#btn-plus');
    await page.click('#plus-menu-record-meeting');
    await page.waitForSelector('.plus-wrap #meeting-confirm:focus');
    await idle();
  };
  await open();
  await page.click('#meeting-video');
  await page.click('#meeting-agent > button');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.waitForSelector('#meeting-agent > button:focus');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#meeting-menu', { state: 'hidden' });
  await idle();
  await open();
  await page.waitForSelector('#meeting-video[aria-checked=true]');
  await page.waitForSelector('#meeting-agent .menu-value:text-is("Freely")');
  await page.setViewportSize({ width: 360, height: 740 });
  await page.waitForFunction(() => {
    const box = document.querySelector('#meeting-menu').getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && box.top >= 0
      && box.bottom <= document.querySelector('.composer').getBoundingClientRect().top;
  });
  const offered = page.waitForRequest(req => {
    if (!req.url().endsWith('/api/rtc/offer')) return false;
    const data = req.postDataJSON();
    return data.mode === 'live' && data.meeting && data.chat_id === 'options' && data.meetingAgentSpeak === 'free';
  }, {timeout: 8000});
  await page.click('#meeting-confirm');
  await offered;
  await page.waitForSelector('#capture-pill:not(.starting):visible');
  await page.waitForSelector('#agent-presence[data-content=camera]:visible');
  await page.click('#capture-pill-stop');
}
