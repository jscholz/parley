import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { notificationText } from './job.ts';

test('a cron card shows the agent text unchanged, plus the cause when the agent knows it', () => {
  const job = { task_name: 'Example job', job_id: 'j1', body: "⚠️ Cron 'Example job' failed: Connection error." };
  assert.equal(notificationText({ kind: 'cron', content: '', job }), "**Example job**\n\n⚠️ Cron 'Example job' failed: Connection error.");
  const withCause = { ...job, diagnosis: { code: 'model_refused', summary: 'Cloud does not serve model-a on this account.' } };
  assert.equal(notificationText({ kind: 'cron', content: '', job: withCause }),
    "**Example job**\n\n⚠️ Cron 'Example job' failed: Connection error.\n\n**Cause:** Cloud does not serve model-a on this account.");
  assert.equal(notificationText({ kind: 'cron', content: '', job: { ...job, diagnosis: null } }),
    "**Example job**\n\n⚠️ Cron 'Example job' failed: Connection error.");
});
