/**
 * @fileoverview Pure helpers for Settings › Tasks (no DOM): how a list of
 * scheduled jobs reads as a day — what ran lately, what is still to come —
 * and a cron expression in plain words. Same cuts and wording as the native
 * app's Tasks screen (mobile/ios/ParleyNative/Core/Insights.swift `Schedule`).
 * Run rows, the console and the option pickers stay in cronJobsModel.ts.
 */
import { type JobDef, isRunActive, relativeTime } from './cronJobsModel.ts';

export type TaskJob = Pick<JobDef, 'id' | 'name' | 'schedule' | 'enabled' | 'state' | 'next_run_at' | 'last_run_at'
  | 'last_status' | 'last_error'> & { last_run?: JobDef['last_run'] };

export const TASK_FILTERS = ['All', 'Live', 'Paused', 'Errors'] as const;
export type TaskFilter = typeof TASK_FILTERS[number];

export function isPaused(job: Pick<TaskJob, 'enabled' | 'state'>): boolean {
  return job.enabled === false || job.state === 'paused';
}

/** The last run went wrong (or the scheduler says the job itself is broken). */
export function hasError(job: Pick<TaskJob, 'state' | 'last_status' | 'last_error' | 'last_run'>): boolean {
  if (job.last_run && isRunActive(job.last_run)) return false;
  return job.state === 'error' || !!job.last_error || job.last_run?.status === 'failed'
    || (!!job.last_status && /fail|error|blocked/i.test(job.last_status));
}

export type TaskStatus = 'Running' | 'Paused' | 'Error' | 'Active';

export function taskStatus(job: TaskJob): TaskStatus {
  if (isRunActive(job.last_run)) return 'Running';
  if (isPaused(job)) return 'Paused';
  return hasError(job) ? 'Error' : 'Active';
}

export function filterTasks<T extends TaskJob>(jobs: T[], filter: TaskFilter): T[] {
  if (filter === 'Live') return jobs.filter((j) => !isPaused(j));
  if (filter === 'Paused') return jobs.filter(isPaused);
  if (filter === 'Errors') return jobs.filter(hasError);
  return jobs;
}

export function filterCounts(jobs: TaskJob[]): Record<TaskFilter, number> {
  return {
    All: jobs.length, Live: filterTasks(jobs, 'Live').length,
    Paused: filterTasks(jobs, 'Paused').length, Errors: filterTasks(jobs, 'Errors').length,
  };
}

function time(hour: string, minute: string): string | null {
  if (!/^\d+$/.test(hour) || !/^\d+$/.test(minute)) return null;
  const h = Number(hour); const m = Number(minute);
  if (h > 23 || m > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

const isInt = (s: string) => /^\d+$/.test(s);
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** A schedule in plain words where it is a common shape; otherwise the expression itself. */
export function describeSchedule(raw: string | null | undefined): string {
  const text = (raw ?? '').trim();
  if (!text) return 'No schedule';
  // the agent's own shorthand: "every 30m", "every 2h".
  const every = /^every\s+(\d+)\s*([mhd])$/i.exec(text);
  if (every) {
    const n = Number(every[1]);
    const unit = { m: 'minute', h: 'hour', d: 'day' }[every[2].toLowerCase() as 'm' | 'h' | 'd'];
    return n === 1 ? `Every ${unit}` : `Every ${n} ${unit}s`;
  }
  const fields = text.split(/\s+/);
  if (fields.length !== 5) return text;
  const [minute, hour, day, month, weekday] = fields;
  const everyDay = day === '*' && month === '*';
  if (everyDay && weekday === '*') {
    if (hour === '*' && /^\*\/\d+$/.test(minute)) {
      const n = Number(minute.slice(2));
      return n === 1 ? 'Every minute' : `Every ${n} minutes`;
    }
    if (hour === '*' && isInt(minute)) return Number(minute) === 0 ? 'Every hour' : `Every hour at :${minute.padStart(2, '0')}`;
    if (/^\*\/\d+$/.test(hour) && isInt(minute)) {
      const n = Number(hour.slice(2));
      return n === 1 ? 'Every hour' : `Every ${n} hours`;
    }
    const hours = hour.split(',');
    const times = hours.map((h) => time(h, minute));
    if (times.every((t): t is string => t !== null)) {
      return times.length === 1 ? `Daily at ${times[0]}` : `Daily at ${times.slice(0, -1).join(', ')} and ${times[times.length - 1]}`;
    }
  }
  const at = everyDay ? time(hour, minute) : null;
  if (at) {
    if (weekday === '1-5') return `Weekdays at ${at}`;
    if (weekday === '0,6' || weekday === '6,0') return `Weekends at ${at}`;
    const days = weekday.split(',');
    if (days.every((d) => isInt(d) && Number(d) <= 7)) return `${days.map((d) => WEEKDAYS[Number(d)]).join(', ')} at ${at}`;
  }
  return text;
}

export const TASK_GROUPS = ['Ran recently', 'Later today', 'Tomorrow', 'Later', 'Paused'] as const;
export type TaskGroupTitle = typeof TASK_GROUPS[number];
export interface TaskGroup<T> { title: TaskGroupTitle; jobs: T[] }

function parse(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

/** Jobs grouped the way a day reads: what ran in the last 24 hours, what is still to come today,
 *  tomorrow, later; paused last. A job that ran recently also appears under its next run. */
export function groupTasks<T extends TaskJob>(jobs: T[], now: Date = new Date()): TaskGroup<T>[] {
  const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
  const endOfTomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 2).getTime();
  const buckets: Record<TaskGroupTitle, T[]> = { 'Ran recently': [], 'Later today': [], Tomorrow: [], Later: [], Paused: [] };
  for (const job of jobs) {
    const last = parse(job.last_run_at);
    if (last !== null && now.getTime() - last < 24 * 3600_000) buckets['Ran recently'].push(job);
    if (isPaused(job)) { buckets.Paused.push(job); continue; }
    const next = parse(job.next_run_at);
    if (next === null) buckets.Later.push(job);
    else if (next < endOfToday) buckets['Later today'].push(job);
    else if (next < endOfTomorrow) buckets.Tomorrow.push(job);
    else buckets.Later.push(job);
  }
  const byNext = (a: T, b: T) => (parse(a.next_run_at) ?? Infinity) - (parse(b.next_run_at) ?? Infinity);
  buckets['Ran recently'].sort((a, b) => (parse(b.last_run_at) ?? 0) - (parse(a.last_run_at) ?? 0));
  buckets['Later today'].sort(byNext); buckets.Tomorrow.sort(byNext); buckets.Later.sort(byNext);
  buckets.Paused.sort((a, b) => a.name.localeCompare(b.name));
  return TASK_GROUPS.filter((title) => buckets[title].length > 0).map((title) => ({ title, jobs: buckets[title] }));
}

export type ClockFormat = (date: Date, withDay: boolean) => string;

const defaultClock: ClockFormat = (date, withDay) => {
  const clock = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return withDay ? `${date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}, ${clock}` : clock;
};

/** The one line under a job's name: "Ran 7m ago" in the recent group, otherwise when it next
 *  runs and its schedule in words ("08:00 · Daily at 08:00 and 20:00"). */
export function taskLine(job: TaskJob, group: TaskGroupTitle, now: number = Date.now(), clock: ClockFormat = defaultClock): string {
  if (group === 'Ran recently' && job.last_run_at) {
    const age = relativeTime(job.last_run_at, now);
    return `Ran ${age || 'recently'}${hasError(job) ? ' · failed' : ''}`;
  }
  const words = describeSchedule(job.schedule);
  const next = parse(job.next_run_at);
  if (next === null || isPaused(job)) return words;
  return `${clock(new Date(next), group === 'Later')} · ${words}`;
}

/** "in 3 hours", "in 12 minutes", "in 2 days" — the large next-run line on a job's page. */
export function untilWords(iso: string | null | undefined, now: number = Date.now()): string {
  const t = parse(iso);
  if (t === null) return '';
  const diff = t - now;
  if (diff <= 0) return 'due now';
  const plural = (n: number, unit: string) => `in ${n} ${unit}${n === 1 ? '' : 's'}`;
  if (diff < 60_000) return 'in under a minute';
  if (diff < 3_600_000) return plural(Math.round(diff / 60_000), 'minute');
  if (diff < 86_400_000) return plural(Math.round(diff / 3_600_000), 'hour');
  return plural(Math.round(diff / 86_400_000), 'day');
}

/** 2362 ms-run → "2.4 s"; a minute or more → "1 min 9 s". */
export function tookWords(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return s % 60 === 0 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 60)} min ${s % 60} s`;
}
