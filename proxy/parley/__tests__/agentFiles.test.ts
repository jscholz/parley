/**
 * Agent text files (memory, SKILL.md) through the proxy: reads and writes
 * forward, and the agent's refusals — 403 read-only, 404 unknown, 409
 * changed-since-read with the current hash — reach the client untouched.
 */
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { startRig } from './proxy-harness.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const put = (url: string, body: unknown) => fetch(url, {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
});

function files() {
  return new Map([
    ['memory:memory', { content: 'notes', editable: true }],
    ['skill:gog', { content: '---\nname: gog\n---\nbody', editable: true }],
    ['skill:bundled/one two', { content: 'shipped', editable: false }],
  ]);
}

test('agent files — memory list, read and save forward; a stale save is a 409 with the current hash', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.agentFiles = files();
    const list = await (await fetch(`${rig.proxyUrl}/api/parley/memory`)).json();
    assert.deepEqual(list.data.map((f: any) => f.id), ['memory']);
    const opened = await (await fetch(`${rig.proxyUrl}/api/parley/memory/memory`)).json();
    assert.equal(opened.content, 'notes');
    assert.equal(opened.hash, hash('notes'));
    const saved = await put(`${rig.proxyUrl}/api/parley/memory/memory`, { content: 'notes v2', base_hash: opened.hash, extra: 'dropped' });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).hash, hash('notes v2'));
    assert.deepEqual(rig.fakeAgent.lastAgentFileWrite, { key: 'memory:memory', body: { content: 'notes v2', base_hash: opened.hash } });
    const stale = await put(`${rig.proxyUrl}/api/parley/memory/memory`, { content: 'mine', base_hash: opened.hash });
    assert.equal(stale.status, 409);
    const body = await stale.json();
    assert.equal(body.error.type, 'conflict');
    assert.equal(body.hash, hash('notes v2'));
  } finally { await rig.stop(); }
});

test('agent files — skill names travel as a query value; read-only and unknown are the agent\'s answers', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.agentFiles = files();
    const odd = await fetch(`${rig.proxyUrl}/api/parley/skills/file?name=${encodeURIComponent('bundled/one two')}`);
    assert.equal(odd.status, 200);
    const view = await odd.json();
    assert.equal(view.editable, false);
    const refused = await put(`${rig.proxyUrl}/api/parley/skills/file?name=${encodeURIComponent('bundled/one two')}`, { content: 'x', base_hash: view.hash });
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).error.type, 'read_only');
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/skills/file?name=${encodeURIComponent('../../auth.json')}`)).status, 404);
    const ok = await put(`${rig.proxyUrl}/api/parley/skills/file?name=gog`, { content: 'new', base_hash: hash('---\nname: gog\n---\nbody') });
    assert.equal(ok.status, 200);
    assert.equal(rig.fakeAgent.agentFiles.get('skill:gog')!.content, 'new');
  } finally { await rig.stop(); }
});

test('agent files — malformed requests stop at the proxy', async () => {
  const rig = await startRig();
  try {
    rig.fakeAgent.agentFiles = files();
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/skills/file`)).status, 400);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/memory/${encodeURIComponent('../x')}`)).status, 400);
    assert.equal((await put(`${rig.proxyUrl}/api/parley/memory/memory`, '{not json')).status, 400);
    assert.equal((await put(`${rig.proxyUrl}/api/parley/memory/memory`, { content: 'x' })).status, 400);
    assert.equal((await put(`${rig.proxyUrl}/api/parley/memory/memory`, { content: 5, base_hash: 'h' })).status, 400);
    assert.equal((await put(`${rig.proxyUrl}/api/parley/memory/memory`, { content: 'x'.repeat(1024 * 1024 + 10), base_hash: 'h' })).status, 413);
    assert.equal(rig.fakeAgent.lastAgentFileWrite, null, 'nothing malformed reached the agent');
  } finally { await rig.stop(); }
});

test('agent files — an agent without the routes is a 404, not a 502', async () => {
  const rig = await startRig();
  try {
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/memory`)).status, 404);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/memory/memory`)).status, 404);
    assert.equal((await fetch(`${rig.proxyUrl}/api/parley/skills/file?name=gog`)).status, 404);
  } finally { await rig.stop(); }
});
