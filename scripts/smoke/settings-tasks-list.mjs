// Settings › Tasks (2026-12-14) — the list that replaced the Cron cards:
// filter chips with counts, jobs grouped by when they run, one line per
// job, and a page per job with Run now and Pause / Resume.
//
//   1. Chips read All 7 / Live 5 / Paused 2 / Errors 1; groups appear in
//      the day's order; a recent job reads "Ran 7m ago", a failed one adds
//      "· failed", an upcoming one reads "<time> · <schedule in words>".
//   2. Paused → only the two paused jobs; Errors → only the failed one;
//      a filter with nothing in it says so.
//   3. A job opens to its page: status pill, schedule in words, next run,
//      prompt, configuration, last run with its error.
//   4. Pause posts {enabled:false}; the pill flips to Paused and the button
//      to Resume; back in the list the counts moved and the job sits under
//      "Paused". Resume posts {enabled:true}.
//   5. Run now posts …/run and the page shows the live run row.
import { waitForReady, pollUntil, assert, shot } from './lib.mjs';
import { openSection, taskJobs, toSectionTop } from './fixtures/insights.mjs';

export const NAME = 'settings-tasks-list';
export const DESCRIPTION = 'Settings › Tasks: filter chips with counts, jobs grouped by when they run, a page per job with Pause/Resume and Run now';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

export function MOCK_SETUP(mock) { mock.setJobs(taskJobs()); }

const chips = (page) => page.$$eval('#tasks-chips .ins-chip', (els) => els.map((e) => e.textContent).join(' | '));
const rows = (page) => page.$$eval('#cron-jobs-host .ins-group', (groups) => groups.map((g) => ({
  title: g.dataset.group, jobs: [...g.querySelectorAll('.task-row')].map((r) => r.dataset.task),
})));
const chipText = (want) => (document.querySelector('#tasks-chips')?.textContent || '').replace(/\s+/g, '') === want;
const card = '#task-detail .cron-job';

async function openTask(page, id) {
  await page.click(`#cron-jobs-host .task-row[data-task="${id}"]`);
  await page.waitForSelector(`${card}[data-cron-job="${id}"]`, { timeout: 5_000 });
}

export default async function run({ page, log, mock }) {
  await waitForReady(page);
  await openSection(page, 'tasks');
  await page.waitForSelector('#cron-jobs-host .task-row', { timeout: 5_000 });

  // 1. chips, groups, lines.
  assert((await chips(page)) === 'All7 | Live5 | Paused2 | Errors1', `chips: ${await chips(page)}`);
  const groups = await rows(page);
  const titles = groups.map((g) => g.title);
  const order = ['Ran recently', 'Later today', 'Tomorrow', 'Later', 'Paused'];
  assert(titles.every((t) => order.includes(t)) && titles.join() === order.filter((t) => titles.includes(t)).join(), `group order: ${titles.join(' › ')}`);
  const find = (title) => groups.find((g) => g.title === title)?.jobs ?? [];
  assert(find('Ran recently').join() === 'sweep,brief,sync', `ran recently, newest first: ${find('Ran recently')}`);
  assert(find('Paused').join() === 'backup,digest', `paused by name: ${find('Paused')}`);
  assert(find('Later').includes('recap'), `a job four days out is under Later: ${JSON.stringify(groups)}`);
  const line = (group, id) => page.$eval(`#cron-jobs-host .ins-group[data-group="${group}"] .task-row[data-task="${id}"] .ins-row-sub`, (e) => e.textContent);
  assert((await line('Ran recently', 'brief')) === 'Ran 7m ago', `recent line: ${await line('Ran recently', 'brief')}`);
  assert((await line('Ran recently', 'sync')) === 'Ran 2h ago · failed', `failed line: ${await line('Ran recently', 'sync')}`);
  assert(/ · Fri at 17:00$/.test(await line('Later', 'recap')), `upcoming line ends with the schedule in words: ${await line('Later', 'recap')}`);
  assert((await line('Paused', 'digest')) === '0 9 1 * *', `an unusual schedule stays as written: ${await line('Paused', 'digest')}`);
  assert((await line('Paused', 'backup')) === 'Daily at 02:15', `paused line is the schedule: ${await line('Paused', 'backup')}`);
  const tones = await page.$$eval('#cron-jobs-host .ins-group[data-group="Ran recently"] .task-row', (els) => els.map((e) => `${e.dataset.task}:${e.dataset.status}`).join());
  assert(tones === 'sweep:Active,brief:Active,sync:Error', `status per row: ${tones}`);
  await toSectionTop(page, 'tasks');
  await shot(page, 'tasks-list');
  log('chips, groups and one-line summaries ✓');

  // 2. filters.
  await page.click('#tasks-chips .ins-chip[data-value="Paused"]');
  await pollUntil(page, () => document.querySelector('#cron-jobs-host')?.dataset.filter === 'Paused', null, { label: 'Paused filter never applied' });
  let now = await rows(page);
  assert(now.length === 1 && now[0].title === 'Paused' && now[0].jobs.join() === 'backup,digest', `Paused filter: ${JSON.stringify(now)}`);
  await page.click('#tasks-chips .ins-chip[data-value="Errors"]');
  await pollUntil(page, () => document.querySelector('#cron-jobs-host')?.dataset.filter === 'Errors', null, { label: 'Errors filter never applied' });
  now = await rows(page);
  assert(now.flatMap((g) => g.jobs).every((id) => id === 'sync') && now.length >= 1, `Errors filter: ${JSON.stringify(now)}`);
  await shot(page, 'tasks-errors');
  log('Paused and Errors filters ✓');

  // 3. a job's page.
  await openTask(page, 'sync');
  assert(await page.$eval('#tasks-list-view', (e) => e.hidden), 'the list is replaced by the page');
  const detail = await page.$eval(card, (e) => ({
    pill: e.querySelector('[data-role="status"]')?.textContent,
    words: e.querySelector('[data-role="schedule-words"]')?.textContent,
    next: e.querySelector('[data-role="next-run"]')?.textContent,
    prompt: e.querySelector('[data-role="prompt"]')?.textContent,
    schedule: e.querySelector('[data-role="schedule"] .ins-fact-value')?.textContent,
    deliver: e.querySelector('[data-role="deliver"]')?.value,
    result: e.querySelector('[data-role="last-result"] .ins-fact-value')?.textContent,
    error: e.querySelector('[data-role="last-error"]')?.textContent,
    groups: [...e.querySelectorAll('.ins-group')].map((g) => g.dataset.group).join(),
  }));
  assert(detail.pill === 'Error' && detail.words === 'Daily at 06:30' && detail.next === 'in 20 hours', `page head: ${JSON.stringify(detail)}`);
  assert(detail.prompt === 'Prompt for Workbook sync' && detail.schedule === '30 6 * * *' && detail.deliver === 'sidekick:old', `prompt + configuration: ${JSON.stringify(detail)}`);
  assert(detail.result === 'error' && /sidekick/.test(detail.error || '') && detail.groups === 'Prompt,Configuration,Last run', `last run: ${JSON.stringify(detail)}`);
  await shot(page, 'task-detail-error', { fullPage: false });
  await page.click('#task-detail [data-role="back"]');
  await pollUntil(page, () => !document.getElementById('tasks-list-view')?.hidden && document.getElementById('task-detail')?.hidden, null, { label: 'back did not return to the list' });
  assert((await page.$eval('#cron-jobs-host', (e) => e.dataset.filter)) === 'Errors', 'the filter survives a visit to a job');
  await page.click('#tasks-chips .ins-chip[data-value="All"]');
  await pollUntil(page, () => document.querySelector('#cron-jobs-host')?.dataset.filter === 'All', null, { label: 'All filter never applied' });
  log('a job opens to its page and back ✓');

  // 4. pause / resume.
  await openTask(page, 'brief');
  assert((await page.textContent(`${card} [data-role="status"]`)) === 'Active', 'brief starts Active');
  assert((await page.textContent(`${card} [data-role="schedule-words"]`)) === 'Daily at 08:00 and 20:00', 'schedule in words');
  await shot(page, 'task-detail');
  await page.click(`${card} [data-role="toggle"]`);
  await page.waitForSelector(`${card}[data-state="Paused"]`, { timeout: 5_000 });
  let post = mock.getLastJobPost();
  assert(post && post.id === 'brief' && post.action === 'update' && post.body.enabled === false, `pause POST: ${JSON.stringify(post)}`);
  assert((await page.textContent(`${card} [data-role="toggle"]`)) === 'Resume', 'button offers Resume');
  assert((await page.$(`${card} [data-role="next-run"]`)) === null, 'a paused job shows no next run');
  await page.click('#task-detail [data-role="back"]');
  await pollUntil(page, chipText, 'All7Live4Paused3Errors1', { label: 'counts did not follow the pause' });
  const paused = (await rows(page)).find((g) => g.title === 'Paused')?.jobs.join();
  assert(paused === 'backup,digest,brief', `paused job moved to Paused: ${paused}`);
  await openTask(page, 'brief');
  await page.click(`${card} [data-role="toggle"]`);
  await page.waitForSelector(`${card}[data-state="Active"]`, { timeout: 5_000 });
  post = mock.getLastJobPost();
  assert(post.body.enabled === true, `resume POST: ${JSON.stringify(post)}`);
  assert((await page.textContent(`${card} [data-role="toggle"]`)) === 'Pause', 'button offers Pause again');
  log('Pause and Resume post and show ✓');

  // 5. run now.
  await page.click(`${card} [data-role="run"]`);
  await page.waitForSelector(`${card} [data-role="latest-run"][data-run-status="running"]`, { timeout: 5_000 });
  post = mock.getLastJobPost();
  assert(post.id === 'brief' && post.action === 'run', `run POST: ${JSON.stringify(post)}`);
  await page.waitForSelector(`${card}[data-state="Running"]`, { timeout: 5_000 });
  assert(await page.$eval(`${card} [data-role="run"]`, (b) => b.disabled), 'Run now is disabled while the run is active');
  await shot(page, 'task-detail-running');
  await page.click('#task-detail [data-role="back"]');
  await page.waitForSelector('#cron-jobs-host .task-row[data-task="brief"][data-status="Running"]', { timeout: 5_000 });
  mock.finishJobRun('brief', { status: 'succeeded', duration_ms: 12_000 });
  await pollUntil(page, () => document.querySelector('#cron-jobs-host .task-row[data-task="brief"]')?.dataset.status === 'Active', null,
    { label: 'the list row never left Running after the run finished' });
  log('Run now shows the live run; the list follows the run ✓');
}
