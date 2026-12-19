// Settings › Agent has one "Model connection" row (provider · model, Change).
// Change opens the same wizard in manage mode, asks the backend for the
// thorough status, and the row reflects the new connection afterwards.
import { waitForReady, openSettingsSection, assert } from './lib.mjs';
import { W, CARD, wizardOpen, wizardClosed, onStep, cardText } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-settings-change';
export const DESCRIPTION = 'Settings › Agent › Model connection row shows provider · model; Change opens the wizard and the row updates';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const ROW = '#settings-group-agent .row[data-setup-row="chat"]';
const rowText = (page, re) => page.waitForFunction(([sel, src]) => new RegExp(src).test(document.querySelector(`${sel} [data-role="setup-summary"]`)?.textContent || ''), [ROW, re.source], { timeout: 10_000, polling: 100 });

export function MOCK_SETUP(mock) {
  mock.setSetup({ needs_setup: false, chat: { status: 'error', provider: 'openrouter', provider_label: 'OpenRouter', model: 'anthropic/claude-sonnet-5.5', detail: 'exhausted (402) (59m 9s left)' } });
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSettingsSection(page, 'agent');
  await rowText(page, /^OpenRouter · anthropic\/claude-sonnet-5\.5: exhausted \(402\) \(59m 9s left\)$/);
  const row = await page.$eval(ROW, (r) => ({ label: r.querySelector('label')?.textContent, button: r.querySelector('[data-role="setup-change"]')?.textContent,
    status: r.dataset.status, anatomy: [...r.children].map((c) => c.className).join(), rows: document.querySelectorAll('#settings-group-agent .row[data-setup-row="chat"]').length }));
  assert(row.label === 'Model connection' && row.button === 'Connect' && row.status === 'error' && row.anatomy === 'row-text,row-control' && row.rows === 1,
    `the row: ${JSON.stringify(row)}`);
  assert((await page.$(W)) === null, 'opening Settings does not open the wizard');
  log('row shows the connection and its problem ✓');

  await page.click(`${ROW} [data-role="setup-change"]`);
  await wizardOpen(page);
  await onStep(page, 'chat', 'options');
  const text = await cardText(page);
  assert(/Model connection/.test(text) && /exhausted \(402\)/.test(text) && !/Step 1 of/.test(text), `manage mode shows the current state, no first-run progress: ${text.slice(0, 200)}`);
  assert(await page.$eval(W, (o) => o.dataset.mode === 'manage' && Number(getComputedStyle(o).zIndex) > Number(getComputedStyle(document.getElementById("settings")).zIndex)), 'the wizard sits above Settings');
  assert(mock.getSetupLog().some((r) => r.route === 'status' && r.detail), 'Change asks the backend for the thorough status (?detail=1)');

  await page.click(`${CARD} .setup-option[data-option="anthropic"]`);
  await onStep(page, 'chat', 'form');
  await page.fill(`${CARD} input[name="api_key"]`, 'sk-ant-good');
  await page.click(`${CARD} [data-role="connect"]`);
  await onStep(page, 'done', 'done');
  assert(/Model connection updated/.test(await cardText(page)) && /Anthropic · claude-sonnet-5/.test(await cardText(page)), 'manage mode ends on a short confirmation, no voice/notification steps');
  await page.click(`${CARD} [data-role="finish"]`);
  await wizardClosed(page);
  await rowText(page, /^Anthropic · claude-sonnet-5$/);
  const after = await page.$eval(ROW, (r) => ({ button: r.querySelector('[data-role="setup-change"]')?.textContent, status: r.dataset.status,
    rows: document.querySelectorAll('#settings-group-agent .row[data-setup-row="chat"]').length }));
  assert(after.button === 'Change' && after.status === 'ready' && after.rows === 1, `row after the change: ${JSON.stringify(after)}`);
  assert(await page.$eval('#settings', (s) => s.classList.contains('on')), 'Settings is still open underneath');
  log('Change → reconnect → row updated ✓');
}
