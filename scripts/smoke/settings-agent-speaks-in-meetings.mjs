// Scenario: "Agent speaks" (synced meetingAgentSpeak) belongs to meetings.
// It is a choice row in Settings › Meetings, not in the Agent profile card;
// picking an option writes the synced setting at once (no Save button).
import { waitForReady, openSettingsSection, pollUntil, assert } from './lib.mjs';

export const NAME = 'settings-agent-speaks-in-meetings';
export const DESCRIPTION = 'Agent speaks lives in the Meetings group as a choice row, shows its value, saves on pick; the Agent profile card no longer has it';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export default async function run({ page, mock }) {
  await waitForReady(page);

  await openSettingsSection(page, 'voice-input');
  const inProfile = await page.evaluate(() => {
    const label = Array.from(document.querySelectorAll('#settings .group-label')).find(el => el.textContent.trim() === 'Agent profile');
    const group = label?.closest('.settings-group');
    return {
      found: !!group,
      hasRow: !!group?.querySelector('#row-meeting-agent-speak, #set-meeting-agent-speak'),
      text: group?.textContent ?? '',
    };
  });
  assert(inProfile.found, 'Agent profile card not found in Settings › Voice');
  assert(!inProfile.hasRow && !/Agent speaks/.test(inProfile.text), 'Agent profile card still holds Agent speaks');
  assert(!/meeting/i.test(await page.locator('#set-agent-name').evaluate(el => el.closest('.row').querySelector('.hint').textContent)),
    'the name hint still explains meeting behaviour');

  await page.click('.settings-nav-btn[data-target="meetings"]');
  await page.waitForSelector('.settings-group[data-section="meetings"]:not([hidden]):not(.adv-hidden)');
  const where = await page.evaluate(() => {
    const row = document.getElementById('row-meeting-agent-speak');
    const group = row?.closest('.settings-group');
    return {
      group: group?.querySelector('.group-label')?.textContent.trim(),
      value: row?.querySelector('.menu-value')?.textContent,
      label: row?.querySelector('.menu-label')?.textContent,
    };
  });
  assert(where.group === 'Meetings', `Agent speaks is in "${where.group}", expected Meetings`);
  assert(where.label === 'Agent speaks', `label was ${where.label}`);
  assert(where.value === 'When addressed', `current value shown as ${where.value}`);

  await page.click('#row-meeting-agent-speak .menu-row:not([role=radio])');
  const descs = await page.$$eval('#row-meeting-agent-speak [role=radio] small', els => els.map(e => e.textContent));
  assert(descs.length === 2 && descs.every(Boolean), `options need a description each: ${JSON.stringify(descs)}`);
  await page.click('#row-meeting-agent-speak [role=radio][data-value=free]');

  await pollUntil(page, () => document.querySelector('#row-meeting-agent-speak .menu-value')?.textContent === 'Freely', null,
    { timeout: 4_000, label: 'row never showed the new value' });
  const start = Date.now();
  while (mock.getUserSetting('meetingAgentSpeak') !== 'free') {
    assert(Date.now() - start < 5_000, 'meetingAgentSpeak never reached the synced store');
    await new Promise(r => setTimeout(r, 100));
  }
}
