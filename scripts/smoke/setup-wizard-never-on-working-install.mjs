// The wizard must NEVER appear on a working install: needs_setup false (an
// agent with a model, with or without an unusable-credential warning) and an
// agent with no setup surface at all both leave the app exactly as it was.
import { waitForReady, assert } from './lib.mjs';
import { W } from './setup-wizard-lib.mjs';

export const NAME = 'setup-wizard-never-on-working-install';
export const DESCRIPTION = 'Setup wizard never shows when needs_setup is false (ready, error-with-detail, or no setup surface) and never gates a send';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

async function expectNoWizard(page, mock, label) {
  await waitForReady(page);
  // The status probe has been answered — only then is "no wizard" meaningful.
  for (let i = 0; i < 100 && !mock.getSetupLog().some((r) => r.route === 'status'); i++) await page.waitForTimeout(100);
  assert(mock.getSetupLog().some((r) => r.route === 'status'), `${label}: the status probe ran`);
  assert(!mock.getSetupLog().some((r) => r.route === 'status' && r.detail), `${label}: page load asks for the cheap answer, not ?detail=1`);
  await page.fill('#composer-input', `ping ${label}`);
  await page.evaluate(() => document.getElementById('composer-send')?.click());
  await page.waitForFunction(() => document.getElementById('composer-input')?.value === '', null, { timeout: 8_000, polling: 100 });
  // Recorded over time, not sampled once: the overlay never mounted at any point.
  assert(await page.evaluate(() => window.__wizardWatch === true), `${label}: the watcher is installed`);
  const everOpen = await page.evaluate(() => window.__wizardSeen);
  assert(everOpen === false, `${label}: the wizard was never shown`);
  assert((await page.$(W)) === null, `${label}: no wizard in the DOM`);
}

export default async function run({ page, log, mock }) {
  await page.addInitScript(() => {
    window.__wizardSeen = false;
    window.__wizardWatch = true;
    new MutationObserver(() => { if (document.querySelector('[data-setup-wizard]')) window.__wizardSeen = true; })
      .observe(document, { childList: true, subtree: true });
  });
  mock.setSetup({ needs_setup: false });
  await expectNoWizard(page, mock, 'ready');
  log('ready model: no wizard ✓');

  mock.setSetup({ needs_setup: false, chat: { status: 'error', provider: 'openrouter', provider_label: 'OpenRouter', model: 'x', detail: 'exhausted (402) (59m 9s left)' } });
  await expectNoWizard(page, mock, 'error');
  log('unusable credential (needs_setup false): no wizard ✓');

  mock.setSetup(null);
  await expectNoWizard(page, mock, 'no-surface');
  log('agent without /v1/setup: no wizard ✓');

  // Control: the same watcher DOES trip when setup is needed, so the three
  // "never shown" results above are not vacuous.
  mock.setSetup({ needs_setup: true });
  await waitForReady(page);
  await page.waitForFunction(() => window.__wizardSeen === true, null, { timeout: 8_000, polling: 100 });
  log('control: the watcher sees the wizard when setup is needed ✓');
}
