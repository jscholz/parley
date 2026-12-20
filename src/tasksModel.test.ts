import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeSchedule, filterCounts, filterTasks, groupTasks, hasError, taskLine, taskStatus, tookWords, untilWords,
} from './tasksModel.ts';

const NOW = new Date(2026, 11, 14, 10, 0, 0);
const at = (hours: number) => new Date(NOW.getTime() + hours * 3600_000).toISOString();
const job = (over: Record<string, unknown>) => ({
  id: 'j', name: 'Job', schedule: '0 8 * * *', enabled: true, state: 'scheduled', next_run_at: null, last_run_at: null,
  last_status: null, last_error: null, last_run: null, ...over,
}) as any;

describe('describeSchedule', () => {
  it('puts common cron shapes into words', () => {
    const cases: Array<[string, string]> = [
      ['0 8 * * *', 'Daily at 08:00'], ['0 8,20 * * *', 'Daily at 08:00 and 20:00'], ['30 6,12,18 * * *', 'Daily at 06:30, 12:30 and 18:30'],
      ['*/15 * * * *', 'Every 15 minutes'], ['*/1 * * * *', 'Every minute'], ['0 * * * *', 'Every hour'], ['5 * * * *', 'Every hour at :05'],
      ['0 */3 * * *', 'Every 3 hours'], ['0 */1 * * *', 'Every hour'], ['0 9 * * 1-5', 'Weekdays at 09:00'], ['0 10 * * 0,6', 'Weekends at 10:00'],
      ['30 7 * * 1,3,5', 'Mon, Wed, Fri at 07:30'], ['0 9 * * 7', 'Sun at 09:00'],
    ];
    for (const [raw, words] of cases) assert.equal(describeSchedule(raw), words, raw);
  });

  it('reads the gateway shorthand', () => {
    assert.equal(describeSchedule('every 30m'), 'Every 30 minutes');
    assert.equal(describeSchedule('Every 1h'), 'Every hour');
    assert.equal(describeSchedule('every 2 d'), 'Every 2 days');
  });

  it('falls back to the expression itself', () => {
    for (const raw of ['0 8 1 * *', '0 8 * 6 *', '61 8 * * *', '0 8-10 * * *', '0 8 * * mon', '@daily', '2026-12-25T09:00', '0 8 * *'])
      assert.equal(describeSchedule(raw), raw);
    assert.equal(describeSchedule(''), 'No schedule');
    assert.equal(describeSchedule(null), 'No schedule');
  });
});

describe('task status and filters', () => {
  const jobs = [
    job({ id: 'ok', last_status: 'ok' }),
    job({ id: 'paused', enabled: false, state: 'paused' }),
    job({ id: 'failed', last_status: 'error', last_error: 'boom' }),
    job({ id: 'failed-run', last_run: { status: 'failed' } }),
    job({ id: 'running', last_error: 'older failure', last_run: { status: 'running' } }),
    job({ id: 'paused-failed', enabled: false, last_error: 'x' }),
  ];

  it('names each job once', () => {
    assert.deepEqual(jobs.map(taskStatus), ['Active', 'Paused', 'Error', 'Error', 'Running', 'Paused']);
    assert.equal(hasError(jobs[4]), false, 'a run in flight is not an error yet');
  });

  it('counts and filters agree', () => {
    assert.deepEqual(filterCounts(jobs), { All: 6, Live: 4, Paused: 2, Errors: 3 });
    assert.deepEqual(filterTasks(jobs, 'Errors').map((j) => j.id), ['failed', 'failed-run', 'paused-failed']);
    assert.deepEqual(filterTasks(jobs, 'Paused').map((j) => j.id), ['paused', 'paused-failed']);
  });
});

describe('groupTasks', () => {
  it('cuts the list into the day: recent, later today, tomorrow, later, paused', () => {
    const groups = groupTasks([
      job({ id: 'tomorrow', next_run_at: at(22) }),
      job({ id: 'soon', next_run_at: at(2), last_run_at: at(-1) }),
      job({ id: 'tonight', next_run_at: at(13) }),
      job({ id: 'next-week', next_run_at: at(24 * 6) }),
      job({ id: 'no-next' }),
      job({ id: 'paused-b', name: 'B', enabled: false, next_run_at: at(1), last_run_at: at(-3) }),
      job({ id: 'paused-a', name: 'A', state: 'paused' }),
      job({ id: 'ran-earlier', next_run_at: at(30), last_run_at: at(-20) }),
      job({ id: 'ran-long-ago', next_run_at: at(50), last_run_at: at(-25) }),
    ], NOW);
    assert.deepEqual(groups.map((g) => [g.title, g.jobs.map((j) => j.id)]), [
      ['Ran recently', ['soon', 'paused-b', 'ran-earlier']],
      ['Later today', ['soon', 'tonight']],
      ['Tomorrow', ['tomorrow', 'ran-earlier']],
      ['Later', ['ran-long-ago', 'next-week', 'no-next']],
      ['Paused', ['paused-a', 'paused-b']],
    ]);
  });

  it('leaves out empty groups', () => {
    assert.deepEqual(groupTasks([job({ next_run_at: at(1) })], NOW).map((g) => g.title), ['Later today']);
    assert.deepEqual(groupTasks([], NOW), []);
  });
});

describe('taskLine', () => {
  const clock = (d: Date, withDay: boolean) => `${withDay ? 'day ' : ''}${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  it('says when it ran in the recent group', () => {
    assert.equal(taskLine(job({ last_run_at: at(-7 / 60) }), 'Ran recently', NOW.getTime(), clock), 'Ran 7m ago');
    assert.equal(taskLine(job({ last_run_at: at(-0.005) }), 'Ran recently', NOW.getTime(), clock), 'Ran just now');
    assert.equal(taskLine(job({ last_run_at: at(-2), last_error: 'x' }), 'Ran recently', NOW.getTime(), clock), 'Ran 2h ago · failed');
  });
  it('says when it runs next, then the schedule in words', () => {
    const j = job({ schedule: '0 8,20 * * *', next_run_at: at(10) });
    assert.equal(taskLine(j, 'Later today', NOW.getTime(), clock), '20:00 · Daily at 08:00 and 20:00');
    assert.equal(taskLine(j, 'Later', NOW.getTime(), clock), 'day 20:00 · Daily at 08:00 and 20:00');
    assert.equal(taskLine(job({ enabled: false, next_run_at: at(1) }), 'Paused', NOW.getTime(), clock), 'Daily at 08:00');
    assert.equal(taskLine(job({ schedule: 'every 30m' }), 'Later', NOW.getTime(), clock), 'Every 30 minutes');
  });
});

describe('durations in words', () => {
  it('untilWords', () => {
    assert.equal(untilWords(at(3), NOW.getTime()), 'in 3 hours');
    assert.equal(untilWords(at(1), NOW.getTime()), 'in 1 hour');
    assert.equal(untilWords(at(0.2), NOW.getTime()), 'in 12 minutes');
    assert.equal(untilWords(at(50), NOW.getTime()), 'in 2 days');
    assert.equal(untilWords(at(-1), NOW.getTime()), 'due now');
    assert.equal(untilWords(null), '');
  });
  it('tookWords', () => {
    assert.equal(tookWords(2362), '2.4 s');
    assert.equal(tookWords(69_000), '1 min 9 s');
    assert.equal(tookWords(120_000), '2 min');
    assert.equal(tookWords(null), '');
  });
});
