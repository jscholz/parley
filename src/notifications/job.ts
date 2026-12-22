export interface JobResult {
  task_name: string;
  job_id: string;
  body: string;
}

// Shared by browser and proxy. Only old deliveries need the English wrapper.
const legacy = /^Cronjob Response:\s*(.+?)\s*\n\(job_id:\s*([^)]+)\)\s*\n-+\s*\n+([\s\S]*?)(?:\n+To stop or manage this job[^\n]*\.?\s*)?$/;

export function jobResult(raw: string, job?: JobResult): JobResult | undefined {
  if (job && typeof job.task_name === 'string' && typeof job.job_id === 'string'
      && typeof job.body === 'string') return job;
  const m = legacy.exec(raw);
  if (m) return { task_name: m[1].trim(), job_id: m[2].trim(), body: m[3].trim() };
}

export function jobPreview(raw: string, job?: JobResult): string {
  const result = jobResult(raw, job);
  return result ? `${result.task_name}: ${result.body}` : raw;
}

export function notificationText(row: { content?: string; kind?: string; job?: JobResult }): string {
  const raw = row.content || '';
  const result = (!row.kind || row.kind === 'cron') && jobResult(raw, row.job);
  return result ? `**${result.task_name}**\n\n${result.body}` : raw;
}
