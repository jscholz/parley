// Scenario: Settings › Tasks — the failure notice's fix link and the job-list
// reloads behave (review round 2, 2026-12-30).
//
// Test plan (mocked):
//   1. The agent has no settings rows (404): the fix falls back to the
//      fleet-wide model picker at once — no long dead wait.
//   2. With a slow settings schema, the user clicks the fix and then closes
//      Settings: when the rows arrive nothing is focused behind their back.
//   3. While Settings is closed, a finished run does not re-read the jobs.
//   4. A slow job-list read that started before an edit cannot undo the edit
//      on screen, and reloads that pile up collapse into one trailing read.
import { waitForReady, pollUntil, assert } from './lib.mjs';
import { openSection } from './fixtures/insights.mjs';

export const NAME = 'settings-tasks-fix-link-and-reload';
export const DESCRIPTION = 'Settings › Tasks: the fix link falls back at once and never focuses after you left; no job reloads while Settings is closed; stale reads never undo an edit';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

const CONN = 'RuntimeError: Connection error.';
const DIAG = { code: 'provider_unreachable', summary: 'The run could not reach Cloud for model-a.', detail: null,
  fix: { label: 'Change the cron model', setting_key: 'cron_model' }, evidence: [] };
let jobs = [];

function job(i) {
  const at = new Date(Date.now() - 600_000).toISOString();
  return {
    id: `job-${i}`, name: `Job ${i}`, schedule: '0 * * * *', enabled: true, state: 'scheduled',
    next_run_at: new Date(Date.now() + 900_000).toISOString(), last_run_at: at, last_status: 'error', last_error: CONN,
    prompt: 'x', deliver: 'local', model: '', provider: '', skills: [], origin: null, failure_group: 'g1',
    last_run: { id: `run-${i}`, job_id: `job-${i}`, status: 'failed', source: 'scheduled', note: null, started_at: at,
      finished_at: at, duration_ms: 1000, error: CONN, delivery: { status: 'none', error: null }, console: false,
      model: 'model-a', model_source: 'configured', models_tried: [], diagnosis: DIAG },
  };
}

export function MOCK_SETUP(mock) {
  jobs = [job(1), job(2)];
  mock.setJobs(jobs);
  mock.setJobsExtras({ failure_groups: [{ id: 'g1', code: DIAG.code, title: '2 scheduled jobs are failing for the same reason',
    summary: DIAG.summary, detail: null, fix: DIAG.fix, evidence: [], count: 2, job_ids: ['job-1', 'job-2'],
    job_names: ['Job 1', 'Job 2'], since: null }] });
  mock.setSettingsSchema(null);   // 1: this agent publishes no settings rows
}

const BANNER = '#tasks-banner-host [data-role="failure-banner"]';
const settingsOpen = (page) => page.evaluate(() => document.getElementById('settings')?.classList.contains('on'));
async function waitNode(fn, ms) {   // poll a node-side condition, never sample once
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return Date.now() - t0; await new Promise((r) => setTimeout(r, 50)); }
  return null;
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSection(page, 'tasks');
  await page.waitForSelector(BANNER, { timeout: 5_000 });
  await page.waitForSelector('#cron-bulk-model-host [data-role="bulk-model"]', { timeout: 5_000 });

  // 1. no settings rows → immediate fallback to the fleet-wide picker
  await page.waitForTimeout(500);   // let the (404) schema load settle
  await page.click(`${BANNER} [data-role="banner-fix"]`);
  const took = await waitNode(() => page.evaluate(() => document.activeElement?.id === 'cron-bulk-model-select'), 8_000);
  assert(took !== null && took < 1_500, `fix fell back to the fleet picker at once (took ${took} ms)`);
  log(`with no settings rows the fix focuses the fleet-wide picker (${took} ms)`);

  // 2. slow schema: click the fix, close Settings, rows arrive → nothing focused
  await page.click('#settings-close');
  await pollUntil(page, () => !document.getElementById('settings')?.classList.contains('on'), null, { label: 'settings did not close' });
  mock.setSettingsSchema([{ id: 'cron_model', label: 'Model for scheduled jobs', category: 'Tasks', type: 'enum',
    value: '', options: [{ value: '', label: 'Same as chat model', group: 'Default' }] }]);
  mock.setSettingsSchemaDelay(2_500);
  await openSection(page, 'tasks');
  await page.waitForSelector(BANNER, { timeout: 5_000 });
  await page.click(`${BANNER} [data-role="banner-fix"]`);
  await page.click('#settings-close');
  await waitNode(async () => !!(await page.$('[data-agent-setting="cron_model"]')), 6_000);
  await page.waitForTimeout(300);
  const focused = await page.evaluate(() => document.activeElement?.id || '');
  assert(focused !== 'agent-set-cron_model' && focused !== 'cron-bulk-model-select',
    `nothing focused after Settings was closed (focused: ${focused})`);
  assert(!(await settingsOpen(page)), 'Settings stayed closed');
  mock.setSettingsSchemaDelay(0);
  log('a fix whose target arrives after Settings closed focuses nothing');

  // 3. Settings closed: a finished run does not re-read the jobs
  const before = mock.getJobsListCount();
  mock.pushEnvelope({ type: 'job_run', chat_id: 'cron', job_id: 'job-1', job_name: 'Job 1',
    run: { ...jobs[0].last_run, id: 'run-1b', started_at: new Date().toISOString(), finished_at: new Date().toISOString() } });
  await page.waitForTimeout(2_000);   // > the reload debounce: an absence needs a wait
  assert(mock.getJobsListCount() === before, `no job reload while Settings is closed (${before} → ${mock.getJobsListCount()})`);
  log('no job-list reload while Settings is closed');

  // 4. stale read vs a newer edit; piled-up reloads collapse
  await openSection(page, 'tasks');
  await page.waitForSelector('#cron-jobs-host .task-row[data-task="job-1"]', { timeout: 5_000 });
  await page.click('#cron-jobs-host .task-row[data-task="job-1"]');
  const card = '#task-detail .cron-job[data-cron-job="job-1"]';
  await page.waitForSelector(card, { timeout: 5_000 });
  mock.setJobsListDelay(2_500);
  const n0 = mock.getJobsListCount();
  const env = (k) => ({ type: 'job_run', chat_id: 'cron', job_id: 'job-2', job_name: 'Job 2',
    run: { ...jobs[1].last_run, id: `run-2-${k}`, started_at: new Date().toISOString(), finished_at: new Date().toISOString() } });
  mock.pushEnvelope(env('a'));
  await waitNode(() => mock.getJobsListCount() > n0, 3_000);           // a slow read is now in flight (old state)
  await page.evaluate(() => {   // record every state the page shows from here on (poll, don't sample)
    const w = window;
    w.__taskStates = [];
    const host = document.getElementById('task-detail');
    const note = () => { const c = host.querySelector('.cron-job[data-cron-job="job-1"]'); if (c) w.__taskStates.push(c.dataset.state); };
    new MutationObserver(note).observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-state'] });
  });
  await page.click(`${card} [data-role="toggle"]`);                    // newer edit: pause
  await page.waitForSelector(`${card}[data-state="Paused"]`, { timeout: 3_000 });
  mock.pushEnvelope(env('b'));
  await page.waitForTimeout(1_000);
  mock.pushEnvelope(env('c'));
  await page.waitForTimeout(6_000);                                    // let every read land
  const states = await page.evaluate(() => window.__taskStates);
  const afterPause = states.slice(states.indexOf('Paused'));
  assert(afterPause.length > 0 && afterPause.every((st) => st === 'Paused'),
    `a stale read never undid the pause on screen (states after pause: ${afterPause.join(',')})`);
  const reads = mock.getJobsListCount() - n0;
  assert(reads <= 3, `reloads coalesce (${reads} reads for 3 finished runs + 1 edit)`);
  mock.setJobsListDelay(0);
  log(`a stale read never undoes an edit; ${reads} coalesced reads`);
}
