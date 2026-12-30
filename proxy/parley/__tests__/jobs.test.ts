/**
 * Scheduled-jobs proxy routes — pin the contract in
 * docs/ABSTRACT_AGENT_PROTOCOL.md "Optional scheduled-jobs extension":
 * GET forwards the agent's payload verbatim, POST forwards the body and
 * returns the updated job, run + runs forward, 404 (no scheduler) and
 * agent validation errors propagate with their envelope.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { startRig } from './proxy-harness.ts';

const JOB = {
  id: 'c06b4603e054', name: 'Press Radar', schedule: '45 3 * * *', enabled: true, state: 'scheduled',
  next_run_at: '2026-09-06T03:45:00+01:00', last_run_at: null, last_status: 'ok', last_error: null,
  prompt: 'Collect press', deliver: 'origin', model: '', provider: '', skills: [],
  origin: { platform: 'parley', chat_id: 'abc', label: 'parley:abc' },
};

test('jobs — list forwards payload with option catalogs', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.setJobs([structuredClone(JOB)]);
    const r = await fetch(`${rig.proxyUrl}/api/parley/jobs`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.object, 'list');
    assert.equal(body.data[0].id, 'c06b4603e054');
    assert.ok(Array.isArray(body.options.deliver) && Array.isArray(body.options.model));
  } finally { await rig.stop(); }
});

test('jobs — failure groups and run diagnoses reach the client verbatim', async () => {
  const rig = await startRig();
  try {
    const diagnosis = { code: 'model_refused_fallback_unreachable', summary: 'Cloud no longer serves model-a on this account.',
      detail: null, fix: { label: 'Change the cron model', setting_key: 'cron_model' }, evidence: ['line'] };
    const job = { ...structuredClone(JOB), failure_group: 'g1',
      last_run: { id: 'r1', job_id: JOB.id, status: 'failed', error: 'RuntimeError: Connection error.', model: 'model-a',
        model_source: 'observed', models_tried: [{ model: 'model-a', provider: 'cloud', outcome: 'refused' }], diagnosis } };
    const group = { id: 'g1', code: diagnosis.code, title: '2 scheduled jobs are failing for the same reason',
      summary: diagnosis.summary, detail: null, fix: diagnosis.fix, evidence: [], count: 2, job_ids: [JOB.id, 'x'],
      job_names: ['Press Radar', 'X'], since: '2026-12-28T09:00:00+00:00' };
    rig.fakeAgent.setJobs([job], { failure_groups: [group] });
    const body = await (await fetch(`${rig.proxyUrl}/api/parley/jobs`)).json();
    assert.deepEqual(body.failure_groups, [group]);
    assert.equal(body.data[0].failure_group, 'g1');
    assert.deepEqual(body.data[0].last_run.diagnosis, diagnosis);
    assert.deepEqual(body.data[0].last_run.models_tried, job.last_run.models_tried);
  } finally { await rig.stop(); }
});

test('jobs — update forwards body and returns the updated job', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.setJobs([structuredClone(JOB)]);
    const r = await fetch(`${rig.proxyUrl}/api/parley/jobs/c06b4603e054`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(r.status, 200);
    const job = await r.json();
    assert.equal(job.enabled, false);
    assert.equal(job.state, 'paused');
    assert.deepEqual(rig.fakeAgent.lastJobPost, { id: 'c06b4603e054', action: 'update', body: { enabled: false } });
  } finally { await rig.stop(); }
});

test('jobs — run forwards and agent validation errors propagate', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.setJobs([structuredClone(JOB)]);
    const run = await fetch(`${rig.proxyUrl}/api/parley/jobs/c06b4603e054/run`, { method: 'POST' });
    assert.equal(run.status, 200);
    assert.equal(rig.fakeAgent.lastJobPost?.action, 'run');
    const bad = await fetch(`${rig.proxyUrl}/api/parley/jobs/c06b4603e054`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deliver: 'bad!target' }),
    });
    assert.equal(bad.status, 400);
    const err = await bad.json();
    assert.equal(err.error.type, 'invalid_request_error');
    const runs = await fetch(`${rig.proxyUrl}/api/parley/jobs/c06b4603e054/runs?limit=5`);
    assert.equal(runs.status, 200);
    assert.equal((await runs.json()).data[0].status, 'completed');
  } finally { await rig.stop(); }
});

test('jobs — 404 when the agent has no scheduler; bad ids rejected at the proxy', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.setJobs(null);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/jobs`)).status, 404);
    const r = await fetch(`${rig.proxyUrl}/api/parley/jobs/${encodeURIComponent('../x')}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 400);
    assert.equal(rig.fakeAgent.lastJobPost, null);
  } finally { await rig.stop(); }
});

test('jobs — bulk model forwards {model} and returns every job with its pin cleared', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.setJobs([
      structuredClone(JOB),
      { ...structuredClone(JOB), id: 'other-job', model: 'gpt-5.6-sol', provider: 'openai-codex' },
    ]);
    const r = await fetch(`${rig.proxyUrl}/api/parley/jobs/model`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-sol' }),
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.object, 'list');
    assert.ok(body.data.every((j: any) => j.model === '' && j.provider === ''));
    assert.deepEqual(rig.fakeAgent.lastBulkModelPost, { model: 'gpt-5.6-sol' });
    // the bulk route must not be swallowed by the {id} route ("model" is
    // a syntactically valid job id too) — confirmed by the 200 above.
  } finally { await rig.stop(); }
});

test('jobs — bulk model rejects a non-string body and propagates a 404 (no scheduler)', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.setJobs([structuredClone(JOB)]);
    const bad = await fetch(`${rig.proxyUrl}/api/parley/jobs/model`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 5 }),
    });
    assert.equal(bad.status, 400);
    rig.fakeAgent.setJobs(null);
    const none = await fetch(`${rig.proxyUrl}/api/parley/jobs/model`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: '' }),
    });
    assert.equal(none.status, 404);
  } finally { await rig.stop(); }
});

test('jobs — delete forwards and the job disappears from the list', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.setJobs([structuredClone(JOB)]);
    const del = await fetch(`${rig.proxyUrl}/api/parley/jobs/c06b4603e054`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    assert.deepEqual(await del.json(), { deleted: true, id: 'c06b4603e054' });
    assert.equal(rig.fakeAgent.lastJobPost?.action, 'delete');
    const list = await (await fetch(`${rig.proxyUrl}/api/parley/jobs`)).json();
    assert.equal(list.data.length, 0);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/jobs/c06b4603e054`, { method: 'DELETE' })).status, 404);
  } finally { await rig.stop(); }
});
