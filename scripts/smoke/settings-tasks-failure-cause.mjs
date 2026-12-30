// Scenario: Settings › Tasks says WHY scheduled jobs fail, once.
//
// Motivating incident (2026-12-30): the provider stopped serving the cron
// model on the account, the fallback model was not answering, and 7 of 15
// jobs failed for two days with rows that all said "Connection error". The
// agent now attaches a diagnosis to each failed run and groups jobs failing
// for the same reason (/v1/jobs failure_groups); Parley renders it.
//
// Test plan (mocked):
//   1. 15 jobs, 7 failing with the same diagnosis; the agent's payload
//      carries one failure group. Settings › Tasks shows ONE notice with the
//      cause; the 7 rows carry a short reference instead of the text.
//   2. Expanding the notice lists the affected jobs and since when.
//   3. The notice's fix button focuses the "Model for scheduled jobs" row
//      (an agent settings row of category Tasks) — even when clicked before
//      the agent's settings have loaded (the schema is slow here on purpose).
//   4. Changing the model through that row POSTs /settings/cron_model and
//      re-reads the jobs (their "follow default" pickers); "Model for all
//      jobs" re-reads the settings rows.
//   5. A failing job's page shows the cause (not the raw error), what the
//      run actually ran on, and the raw error folded under Details.
//   6. When the jobs succeed again (a run-finished envelope → the list is
//      re-read), the notice and the row references are gone.
import { waitForReady, pollUntil, assert, shot } from './lib.mjs';
import { openSection, toSectionTop } from './fixtures/insights.mjs';

export const NAME = 'settings-tasks-failure-cause';
export const DESCRIPTION = 'Settings › Tasks: one notice for jobs failing for the same reason, a fix that focuses the cron model row, the cause on the job page, and the notice clearing';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

const CONN = 'RuntimeError: Connection error.';
const SUMMARY = 'Cloud no longer serves model-a on this account. The fallback model is not answering, so the run '
  + 'could not continue. Change the cron model.';
const DIAGNOSIS = {
  code: 'model_refused_fallback_unreachable',
  summary: SUMMARY,
  detail: 'The fallback model local-model (local) did not answer.',
  fix: { label: 'Change the cron model', setting_key: 'cron_model' },
  // Sentences the agent composes from the recorded fields — never raw provider text.
  evidence: [
    '12:30:58 — model-a via Cloud at https://api.example.test: refused for this account (HTTP 400)',
    '12:31:01 — local-model via local at http://localhost:8000: did not answer',
  ],
};
const FAILING = 7;
const TOTAL = 15;
const SINCE = new Date(Date.now() - 2 * 86400_000).toISOString();

let jobs = [];

function makeJobs() {
  const now = Date.now();
  return Array.from({ length: TOTAL }, (_, i) => {
    const failing = i < FAILING;
    const startedAt = new Date(now - (i + 1) * 600_000).toISOString();
    return {
      id: `job-${String(i).padStart(2, '0')}`, name: `Scheduled job ${i + 1}`, schedule: '0 * * * *', enabled: true,
      state: 'scheduled', next_run_at: new Date(now + (i + 1) * 900_000).toISOString(), last_run_at: startedAt,
      last_status: failing ? 'error' : 'ok', last_error: failing ? CONN : null, prompt: 'Check the inbox', deliver: 'local',
      model: '', provider: '', skills: [], origin: null, failure_group: failing ? 'g-incident' : null,
      last_run: {
        id: `run-${i}`, job_id: `job-${String(i).padStart(2, '0')}`, status: failing ? 'failed' : 'succeeded',
        source: 'scheduled', note: null, started_at: startedAt, finished_at: startedAt, duration_ms: 300_000,
        error: failing ? CONN : null, delivery: { status: failing ? 'none' : 'delivered', error: null }, console: false,
        model: 'model-a', model_source: failing ? 'observed' : 'configured',
        models_tried: failing ? [
          { model: 'model-a', provider: 'cloud', outcome: 'refused' },
          { model: 'local-model', provider: 'custom:local', outcome: 'no answer' }] : [],
        diagnosis: failing ? DIAGNOSIS : null,
      },
    };
  });
}

const GROUP = {
  id: 'g-incident', code: DIAGNOSIS.code, title: `${FAILING} scheduled jobs are failing for the same reason`,
  summary: SUMMARY, detail: DIAGNOSIS.detail, fix: DIAGNOSIS.fix, evidence: DIAGNOSIS.evidence, count: FAILING,
  job_ids: Array.from({ length: FAILING }, (_, i) => `job-${String(i).padStart(2, '0')}`),
  job_names: Array.from({ length: FAILING }, (_, i) => `Scheduled job ${i + 1}`), since: SINCE,
};

const V = (provider, model) => JSON.stringify([provider, model]);

export function MOCK_SETUP(mock) {
  jobs = makeJobs();
  mock.setSettingsSchemaDelay(2_500);
  mock.setJobs(jobs);
  mock.setJobsExtras({ failure_groups: [GROUP] });
  mock.setSettingsSchema([
    { id: 'model', label: 'Model', category: 'Agent', type: 'enum', value: 'cloud:model-b',
      options: [{ value: 'cloud:model-a', label: 'Model A', group: 'Cloud' }, { value: 'cloud:model-b', label: 'Model B', group: 'Cloud' }] },
    { id: 'cron_model', label: 'Model for scheduled jobs', category: 'Tasks', type: 'enum', value: V('cloud', 'model-a'),
      description: "Used by every job without its own model. Changes apply from each job's next run.",
      options: [
        { value: '', label: 'Same as chat model (Model B)', group: 'Default' },
        { value: V('cloud', 'model-a'), label: 'Model A', group: 'Cloud' },
        { value: V('cloud', 'model-b'), label: 'Model B', group: 'Cloud' }] },
  ]);
}

const BANNER = '#tasks-banner-host [data-role="failure-banner"]';

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSection(page, 'tasks');
  await page.waitForSelector(BANNER, { timeout: 5_000 });

  // 3a. the fix works even before the agent's settings rows have arrived
  const rowYet = await page.$('#settings-group-tasks [data-agent-setting="cron_model"]');
  assert(!rowYet, 'precondition: the settings rows are still loading when the fix is clicked');
  assert(await page.$eval(`${BANNER}`, (b) => b.getAttribute('role')) === 'status', 'the notice is announced (role=status)');
  await page.click(`${BANNER} [data-role="banner-fix"]`);
  await pollUntil(page, () => document.activeElement?.id === 'agent-set-cron_model', null,
    { label: 'the fix clicked before the settings loaded did not focus the cron model row once they did', timeout: 8_000 });
  mock.setSettingsSchemaDelay(0);
  log('a fix clicked while the settings are still loading focuses the row once it arrives');

  // 1. one notice, rows reference it
  const banner = await page.$$eval(BANNER, (els) => els.map((e) => ({
    code: e.dataset.code, title: e.querySelector('.ins-row-title')?.textContent,
    summary: e.querySelector('[data-role="banner-summary"]')?.textContent,
    fix: e.querySelector('[data-role="banner-fix"]')?.textContent,
  })));
  assert(banner.length === 1, `exactly one notice; got ${banner.length}`);
  assert(banner[0].title === '7 scheduled jobs are failing for the same reason', `notice title: ${banner[0].title}`);
  assert(banner[0].summary === SUMMARY && banner[0].fix === 'Change the cron model', `notice: ${JSON.stringify(banner[0])}`);
  // A job can appear in more than one time group (e.g. "Ran recently" and "Later today").
  await pollUntil(page, () => new Set([...document.querySelectorAll('#cron-jobs-host .task-row')].map((e) => e.dataset.task)).size === 15,
    null, { label: 'all 15 jobs listed' });
  const rows = await page.$$eval('#cron-jobs-host .task-row', (els) => els.map((e) => ({
    id: e.dataset.task, group: e.dataset.failureGroup || null, sub: e.querySelector('.ins-row-sub')?.textContent || '' })));
  const referenced = rows.filter((r) => r.group === 'g-incident');
  assert(new Set(referenced.map((r) => r.id)).size === FAILING && rows.filter((r) => r.group).every((r) => Number(r.id.slice(4)) < FAILING), `7 rows reference the notice; got ${referenced.length}`);
  assert(referenced.every((r) => r.sub === 'Failing · same cause as the notice above'), `row reference: ${JSON.stringify(referenced[0])}`);
  assert(rows.every((r) => !r.sub.includes('no longer serves')), 'no row repeats the notice text');
  log('one notice with the cause; the 7 failing rows carry a short reference');

  await page.waitForSelector('#settings-group-tasks [data-agent-setting="cron_model"]', { timeout: 5_000 });
  const order = await page.evaluate(() => {
    const host = document.getElementById('settings-group-tasks');
    const kids = [...host.children];
    const at = (sel) => kids.findIndex((k) => k.matches(sel));
    return { banner: at('#tasks-banner-host'), row: at('[data-agent-setting="cron_model"]'), list: at('#tasks-list-view') };
  });
  assert(order.banner < order.row && order.row < order.list, `notice, then the cron model row, then the list: ${JSON.stringify(order)}`);
  await toSectionTop(page, 'tasks');
  await shot(page, 'tasks-banner');

  // 2. expand: affected jobs and since when
  await page.click(`${BANNER} [data-role="banner-more"] summary`);
  await pollUntil(page, () => document.querySelectorAll('#tasks-banner-host .task-banner-job').length === 7, null,
    { label: 'the expanded notice lists the 7 jobs' });
  const more = await page.textContent(`${BANNER} [data-role="banner-more"] summary`);
  assert(/^Since .+ · 7 jobs$/.test(more || ''), `since + count: ${more}`);
  await shot(page, 'tasks-banner-expanded');
  log('expanding the notice lists the affected jobs and since when');

  // 4. change the model through the row
  const listsBefore = mock.getJobsListCount();
  await page.selectOption('#agent-set-cron_model', V('cloud', 'model-b'));
  await pollUntil(page, (v) => document.getElementById('agent-set-cron_model')?.value === v, V('cloud', 'model-b'),
    { label: 'the cron model row did not keep the choice' });
  let post = null;
  for (const t0 = Date.now(); Date.now() - t0 < 8_000;) {   // poll the mock, never sample once
    post = mock.getLastSettingsPost();
    if (post) break;
    await page.waitForTimeout(100);
  }
  assert(post && post.id === 'cron_model' && post.body?.value === V('cloud', 'model-b'), `settings POST: ${JSON.stringify(post)}`);
  for (const t0 = Date.now(); Date.now() - t0 < 8_000 && mock.getJobsListCount() === listsBefore;) await page.waitForTimeout(100);
  assert(mock.getJobsListCount() > listsBefore, 'changing the cron model re-reads the jobs');
  log('the row POSTs /settings/cron_model and the jobs are re-read');

  // 4b. "Model for all jobs" also rewrites cron.model → the row is re-read
  const schemasBefore = mock.getSettingsSchemaCount();
  page.once('dialog', (d) => d.accept());
  await page.selectOption('#cron-bulk-model-host [data-role="bulk-model"]', 'gpt-5.6-sol');
  for (const t0 = Date.now(); Date.now() - t0 < 8_000 && mock.getSettingsSchemaCount() === schemasBefore;) await page.waitForTimeout(100);
  assert(mock.getSettingsSchemaCount() > schemasBefore, '"Model for all jobs" re-reads the settings rows');
  log('"Model for all jobs" re-reads the cron model row');

  // 5. a failing job's page
  await page.click('#cron-jobs-host .task-row[data-task="job-00"]');
  const card = '#task-detail .cron-job[data-cron-job="job-00"]';
  await page.waitForSelector(card, { timeout: 5_000 });
  const pageView = await page.$eval(card, (e) => ({
    error: e.querySelector('[data-role="last-error"]')?.textContent, code: e.querySelector('[data-role="last-error"]')?.dataset.code,
    ranOn: e.querySelector('[data-role="last-model"] .ins-fact-value')?.textContent,
    runRow: e.querySelector('[data-role="latest-run"] [data-role="run-diagnosis"]')?.textContent,
    fix: e.querySelector('[data-role="fix"]')?.textContent,
    details: e.querySelector('[data-role="evidence"]')?.textContent || '',
  }));
  assert(pageView.error === SUMMARY && pageView.code === DIAGNOSIS.code, `job page cause: ${JSON.stringify(pageView)}`);
  assert(pageView.ranOn === 'model-a (refused) → local-model (no answer)', `ran on: ${pageView.ranOn}`);
  assert(!pageView.runRow && pageView.fix === 'Change the cron model', `the run row does not repeat the cause; fix offered: ${JSON.stringify(pageView)}`);
  assert(pageView.details.includes(CONN), 'the raw error stays available under Details');
  assert(await page.$eval('#tasks-banner-host', (h) => h.hidden), 'the notice is a list-level thing; hidden on a job page');
  assert(await page.$eval('#settings-group-tasks [data-agent-setting="cron_model"]', (r) => getComputedStyle(r).display === 'none'),
    'a job page starts at its back button: the section-level cron model row is hidden there');
  await toSectionTop(page, 'tasks');
  await shot(page, 'tasks-job-page');
  if (process.env.SMOKE_SHOTS) {
    const last = await page.$(`${card} [data-group="Last run"]`);
    await last?.evaluate((e) => { e.querySelector('details')?.setAttribute('open', ''); e.scrollIntoView({ block: 'start' }); });
    await shot(page, 'tasks-job-last-run');
    await last?.evaluate((e) => e.querySelector('details')?.removeAttribute('open'));
  }
  log('the job page shows the cause, what the run ran on, and the raw error under Details');
  await page.click('#task-detail [data-role="back"]');
  await page.waitForSelector(BANNER, { timeout: 5_000 });

  // 6. the jobs succeed again → the notice clears
  for (const j of jobs) {
    Object.assign(j, { last_status: 'ok', last_error: null, failure_group: null });
    Object.assign(j.last_run, { status: 'succeeded', error: null, diagnosis: null, model_source: 'observed',
      models_tried: [{ model: 'model-b', provider: 'cloud', outcome: 'answered' }], model: 'model-b' });
  }
  mock.setJobsExtras({ failure_groups: [] });
  jobs[0].last_run.status = 'running';
  mock.finishJobRun('job-00');
  await pollUntil(page, () => !document.querySelector('#tasks-banner-host [data-role="failure-banner"]')
    && document.getElementById('tasks-banner-host')?.hidden
    && !document.querySelector('#cron-jobs-host .task-row[data-failure-group]'), null,
  { label: 'the notice did not clear once the jobs succeeded', timeout: 8_000 });
  log('when the jobs succeed again the notice and the row references are gone');
}
