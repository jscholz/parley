// Scenario: Settings › Tasks keeps everything the Cron cards could do
// (docs/ABSTRACT_AGENT_PROTOCOL.md "Optional scheduled-jobs extension").
// The list and a job's page are covered by settings-tasks-list; this one
// pins the controls that moved onto the job's page and the fleet-wide one
// under the list.
//
// Test plan (mocked):
//   1. Mock /api/parley/jobs with two jobs: one healthy (delivers to its
//      origin Parley chat), one whose last run failed.
//   2. Open Settings › Tasks; two rows. The failed job's page shows the
//      Error pill, its error line and its (unlisted) delivery target; the
//      healthy one links to its origin chat (?chat=<id>).
//   3. Pause the healthy job → POST {enabled:false}; the page re-renders
//      as Paused from the agent's response.
//   4. Change the delivery target to a Parley chat → POST {deliver:…}
//      and the deep link now points at the target chat.
//   5. Pin the model → POST {model:…}; the picker keeps the pin.
//   5b. Back in the list, "Model for all jobs" shows "Mixed" (jobs
//      disagree); picking a value → POST /v1/jobs/model, clears every
//      per-job pin, and the header re-renders from that one response.
//   6. "Run now" → POST …/run; a live run row appears (Running…).
//   7. Delete (in-app confirm) → DELETE …/{id}; back to the list, row gone.
import { waitForReady, openSettingsSection, pollUntil, assert } from './lib.mjs';

export const NAME = 'settings-cron-panel';
export const DESCRIPTION = 'Settings › Tasks: a job\'s page posts pause/deliver/model/run/delete, and "Model for all jobs" repoints the fleet, via /v1/jobs';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  mock.setJobs([
    {
      id: 'job-brief', name: 'Daily brief', schedule: '0 7 * * *', enabled: true, state: 'scheduled',
      next_run_at: new Date(Date.now() + 3 * 3600_000).toISOString(), last_run_at: new Date(Date.now() - 21 * 3600_000).toISOString(),
      last_status: 'ok', last_error: null, prompt: 'Summarise the day', deliver: 'origin', model: '', provider: '',
      skills: ['gog'], origin: { platform: 'parley', chat_id: 'chat-origin', label: 'parley:chat-origin' },
    },
    {
      id: 'job-sync', name: 'Workbook sync', schedule: '30 6 * * *', enabled: true, state: 'scheduled',
      next_run_at: new Date(Date.now() + 9 * 3600_000).toISOString(), last_run_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
      last_status: 'failed', last_error: "delivery platform 'sidekick' is not a known cron delivery target",
      prompt: 'Sync the workbook', deliver: 'sidekick:old', model: '', provider: '', skills: [], origin: null,
    },
  ]);
}


const card = (id) => `#task-detail .cron-job[data-cron-job="${id}"]`;
const row = (id) => `#cron-jobs-host .task-row[data-task="${id}"]`;

async function openTask(page, id) {
  await page.click(row(id));
  await page.waitForSelector(card(id), { timeout: 5_000 });
}
async function backToList(page) {
  await page.click('#task-detail [data-role="back"]');
  await pollUntil(page, () => !document.getElementById('tasks-list-view')?.hidden && document.getElementById('task-detail')?.hidden, null, { label: 'back did not return to the list' });
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSettingsSection(page, 'tasks');
  log('settings panel opened to Tasks');

  await page.waitForSelector(row('job-sync'), { timeout: 5_000 });
  const ids = await page.$$eval('#cron-jobs-host .task-row', (els) => [...new Set(els.map((e) => e.dataset.task))].sort().join());
  assert(ids === 'job-brief,job-sync', `two jobs listed; got ${ids}`);

  const read = (id) => page.$eval(card(id), (e) => ({
    state: e.dataset.state, pill: e.querySelector('[data-role="status"]')?.textContent,
    error: e.querySelector('[data-role="last-error"]')?.textContent || null,
    link: e.querySelector('[data-role="chat-link"]')?.getAttribute('href') || null,
    deliver: e.querySelector('[data-role="deliver"]')?.value,
    model: e.querySelector('[data-role="model"]')?.value,
  }));
  await openTask(page, 'job-sync');
  const sync = await read('job-sync');
  assert(sync.pill === 'Error' && /sidekick/.test(sync.error || ''), `failed job's page: ${JSON.stringify(sync)}`);
  // The failed job's current (unlisted) target must still be selectable so the picker shows the truth.
  assert(sync.deliver === 'sidekick:old', `unlisted current target kept: ${sync.deliver}`);
  await backToList(page);
  await openTask(page, 'job-brief');
  const brief = await read('job-brief');
  assert(brief.pill === 'Active' && brief.link === '?chat=chat-origin', `healthy job's page: ${JSON.stringify(brief)}`);
  log('status pills, error line and origin deep link OK');

  // 3. pause
  await page.click(`${card('job-brief')} [data-role="toggle"]`);
  await page.waitForSelector(`${card('job-brief')}[data-state="Paused"]`, { timeout: 3_000 });
  let post = mock.getLastJobPost();
  assert(post && post.id === 'job-brief' && post.action === 'update' && post.body.enabled === false,
    `pause POST: ${JSON.stringify(post)}`);
  log('Pause posts {enabled:false} and re-renders paused');
  await backToList(page);

  // 4. redirect delivery
  await openTask(page, 'job-sync');
  await page.selectOption(`${card('job-sync')} [data-role="deliver"]`, 'parley:chat-press');
  await page.waitForFunction(() => document.querySelector('#task-detail .cron-job[data-cron-job="job-sync"] [data-role="chat-link"]')?.getAttribute('href') === '?chat=chat-press', null, { timeout: 3_000 });
  post = mock.getLastJobPost();
  assert(post.id === 'job-sync' && post.body.deliver === 'parley:chat-press', `deliver POST: ${JSON.stringify(post)}`);
  log('delivery redirect posts and the deep link follows the new target');

  // 5. pin model
  await page.selectOption(`${card('job-sync')} [data-role="model"]`, 'gpt-5.6-sol');
  await pollUntil(page, () => document.querySelector('#task-detail .cron-job[data-cron-job="job-sync"]:not(.cron-job-busy) [data-role="model"]')?.value === 'gpt-5.6-sol',
    null, { label: 'the model pin did not stick on the page' });
  post = mock.getLastJobPost();
  assert(post.body.model === 'gpt-5.6-sol', `model POST: ${JSON.stringify(post)}`);
  log('model pin posts and the picker keeps it');
  await backToList(page);

  // 5b. "Model for all jobs" — job-brief is unpinned, job-sync just got
  // pinned above, so the header must show "Mixed"; picking a value clears
  // BOTH jobs' per-job pin from one response.
  const bulkSel = '#cron-bulk-model-host [data-role="bulk-model"]';
  await page.waitForSelector(bulkSel, { timeout: 3_000 });
  let bulkLabel = await page.$eval(bulkSel, (s) => s.options[s.selectedIndex]?.textContent);
  assert(bulkLabel === 'Mixed — jobs use different models', `bulk header before: ${bulkLabel}`);
  // 5b-i. DISMISSING the blast-radius confirm must write nothing (field
  // 2026-09-08: one selection in this native <select> silently repointed
  // all 12 of the owner's real jobs at an out-of-credit provider).
  const postsBefore = mock.getLastBulkModelPost();
  page.once('dialog', (d) => d.dismiss());
  await page.selectOption(bulkSel, 'openrouter/decoy-model');
  await pollUntil(page, () => {
    const s = document.querySelector('#cron-bulk-model-host [data-role="bulk-model"]');
    return s?.options[s.selectedIndex]?.textContent === 'Mixed — jobs use different models';
  }, null, { label: 'the picker did not revert to the real state after the confirm was dismissed' });
  const afterDismiss = mock.getLastBulkModelPost();
  assert(JSON.stringify(afterDismiss) === JSON.stringify(postsBefore),
    `dismissed confirm must not POST: ${JSON.stringify(afterDismiss)}`);
  log('Dismissing the fleet-change confirm writes nothing and reverts the picker');

  // 5b-ii. Accepting it applies to every job.
  page.once('dialog', (d) => d.accept());
  await page.selectOption(bulkSel, 'gpt-5.6-sol');
  await pollUntil(page, () => {
    const s = document.querySelector('#cron-bulk-model-host [data-role="bulk-model"]');
    return s?.options[s.selectedIndex]?.textContent === 'Follow default (gpt-5.6-sol)';
  }, null, { label: 'the bulk header never showed the new default' });
  const bulkPost = mock.getLastBulkModelPost();
  assert(bulkPost && bulkPost.model === 'gpt-5.6-sol', `bulk model POST: ${JSON.stringify(bulkPost)}`);
  assert(/unpinned jobs follow the agent default \(gpt-5\.6-sol\)/.test(await page.textContent('#tasks-summary')), 'the summary names the new default');
  await openTask(page, 'job-sync');
  assert((await read('job-sync')).model === '', `job-sync's own pin cleared: ${(await read('job-sync')).model}`);
  log('"Model for all jobs" shows Mixed, then clears every pin and shows the new default');

  // 6. run now → the agent fires immediately and answers with the run;
  //    the page shows a live run row (not a vanishing notice).
  await page.click(`${card('job-sync')} [data-role="run"]`);
  await page.waitForSelector(`${card('job-sync')} [data-role="latest-run"][data-run-status="running"]`, { timeout: 3_000 });
  const runLabel = await page.textContent(`${card('job-sync')} [data-role="latest-run"] [data-role="run-label"]`);
  assert(/^Running/.test(runLabel), `run row reads Running…, got "${runLabel}"`);
  await page.waitForSelector(`${card('job-sync')}[data-state="Running"]`, { timeout: 3_000 });
  assert((await page.textContent(`${card('job-sync')} [data-role="status"]`)) === 'Running', 'status pill flips to Running while the run is active');
  log('Run now posts to /run and shows a live run row');
  await backToList(page);

  // 7. delete (in-app confirm: Cancel keeps the job, the labelled button deletes it)
  await openTask(page, 'job-brief');
  await page.click(`${card('job-brief')} [data-role="delete"]`);
  await page.waitForSelector('.sk-confirm-overlay .sk-confirm-accept', { timeout: 3_000 });
  await page.click('.sk-confirm-overlay .sk-confirm-cancel');
  await pollUntil(page, () => !document.querySelector('.sk-confirm-overlay'), null, { label: 'the delete confirm did not close' });
  assert(mock.getLastJobPost().action !== 'delete', 'cancelling the confirm deletes nothing');
  await page.click(`${card('job-brief')} [data-role="delete"]`);
  await page.click('.sk-confirm-overlay .sk-confirm-accept');
  await pollUntil(page, () => !document.getElementById('tasks-list-view')?.hidden && !document.querySelector('#cron-jobs-host .task-row[data-task="job-brief"]')
    && !!document.querySelector('#cron-jobs-host .task-row[data-task="job-sync"]'), null, { label: 'the deleted job did not leave the list' });
  post = mock.getLastJobPost();
  assert(post.id === 'job-brief' && post.action === 'delete', `delete: ${JSON.stringify(post)}`);
  log('Delete confirms, DELETEs, and returns to the list without the job');
}
