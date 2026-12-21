import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { promises as fs } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { installMockBackend } from './mock-backend.mjs';
import { pollUntil, waitForReady } from './lib.mjs';

export const NAME = 'capture-meeting-buffer';
export const DESCRIPTION = '30s offline during recording drains ordered, independently decodable units to both readers';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';

export function MOCK_SETUP(mock) {
  mock.addChat('room', { title: 'Room', messages: [], lastActiveAt: Date.now() });
}

export default async function run({ page, mock }) {
  const capture = await import('../../proxy/parley/capture.ts');
  const { initCaptureTranscription } = await import('../../proxy/parley/captureTranscribe.ts');
  const dir = await fs.mkdtemp(resolve('.meeting-smoke-'));
  const context = await page.context().browser().newContext();
  try {
    await waitForReady(page);
    const watcher = await context.newPage();
    const remote = await installMockBackend(watcher);
    remote.addChat('room', { title: 'Room', messages: [], lastActiveAt: Date.now() });
    await waitForReady(watcher);
    capture.initCapture({ dir });
    const landed = [];
    let count = 0;
    initCaptureTranscription({
      bridgeUrl: 'http://mock', pushDebounceMs: 50,
      fetchFn: async () => Response.json({ transcript: 'Phrase ' + count++ }),
      pushFn: doc => { for (const client of [mock, remote]) client.pushEnvelope({ ...doc }); },
    });
    let offline = true;
    await page.route('**/api/parley/captures/*/segments/*', async route => {
      if (offline) return route.abort('connectionfailed');
      const req = route.request();
      const seq = Number(req.url().split('/').pop());
      const audio = req.postDataBuffer();
      const headers = req.headers();
      const t0Ms = Number(headers['x-parley-t0-ms']);
      assert.equal(headers['x-parley-sha256'], createHash('sha256').update(audio).digest('hex'));
      execFileSync('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'null', '-'], { input: audio });
      await capture.putSegment(req.url().split('/').at(-3), seq, audio, { t0Ms, mime: headers['content-type'] });
      landed.push({ seq, t0Ms });
      await route.fulfill({ json: { ok: true, seq } });
    });
    await page.evaluate(() => document.getElementById('plus-menu-record-meeting').click());
    await pollUntil(page, async () => (await import('/build/capture/recorder.mjs')).getCaptureState().registered);
    const { captureId, segmentMs } = await page.evaluate(async () => (await import('/build/capture/recorder.mjs')).getCaptureState());
    assert.equal(segmentMs, 5000);
    await capture.createCapture({ id: captureId, linkedChat: 'room', diarize: false });
    remote.addCapture('room', { id: captureId, status: 'recording', endedAt: null });
    await page.context().setOffline(true);
    await page.waitForTimeout(30_000);
    assert.equal(landed.length, 0);
    offline = false;
    await page.context().setOffline(false);
    for (const client of [watcher, page]) {
      const doc = await pollUntil(client, async id => {
        const { listDocs } = await import('/build/rightDrawer/docStore.mjs');
        const content = listDocs().find(d => d.captureId === id && d.content?.includes('Phrase 5'))?.content;
        return content?.includes('Phrase 5') && content;
      }, captureId, { timeout: 30_000, label: client === page ? "recorder missed transcript" : "watcher missed transcript" });
      assert.deepEqual(doc.match(/Phrase \d+/g).slice(0, 6),
        Array.from({ length: 6 }, (_, i) => 'Phrase ' + i));
    }
    assert.deepEqual(landed.slice(0, 6).map(s => s.seq), [0, 1, 2, 3, 4, 5]);
    for (let i = 1; i < 6; i++) assert.ok(Math.abs(landed[i].t0Ms - landed[i-1].t0Ms - 5000) < 1000);
    await page.unroute('**/api/parley/captures/*/segments/*');
    await page.click('#capture-pill-stop');
  } finally {
    capture.setCaptureHooks(null);
    await context.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
}
