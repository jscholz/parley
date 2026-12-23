import { it } from 'node:test';
import assert from 'node:assert/strict';
import { cameraGrace } from './cameraGrace.ts';

it('failed recording bounces cannot extend the first interruption deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 100;
  let released = 0;
  const grace = cameraGrace(() => released++, () => now);
  grace.interrupt();
  for (let i = 0; i < 4; i++) {
    now += 1000;
    t.mock.timers.tick(1000);
    const session = new AbortController();
    grace.recording(session.signal);
    session.abort();
    grace.interrupt();
    await Promise.resolve();
  }
  assert.equal(released, 0);
  now += 1000;
  t.mock.timers.tick(1000);
  assert.equal(released, 1);
});

it('stable recording cancels the old deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let released = 0;
  const grace = cameraGrace(() => released++, () => 0);
  grace.interrupt();
  grace.recording(new AbortController().signal);
  await Promise.resolve();
  t.mock.timers.tick(5000);
  assert.equal(released, 0);
});
