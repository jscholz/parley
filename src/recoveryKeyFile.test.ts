import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxLabel, recoveryKeyFileName, recoveryKeyFileText } from './recoveryKeyFile.ts';

const KEY = 'abcde-fghij-klmno-pqrst-uvwxy-z2345';
const DAY = new Date(2026, 11, 20, 23, 59);

test('box label: the first DNS label of a name, "box" for addresses', () => {
  assert.equal(boxLabel('redacted.redacted.ts.net'), 'redacted');
  assert.equal(boxLabel('redacted'), 'redacted');
  assert.equal(boxLabel('127.0.0.1'), 'box');
  assert.equal(boxLabel('::1'), 'box');
  assert.equal(boxLabel('localhost'), 'box');
  assert.equal(boxLabel(''), 'box');
  assert.equal(boxLabel('we!rd_.example'), 'werd');
});

test('file name: parley-recovery-key-<box>-<local date>.txt', () => {
  assert.equal(recoveryKeyFileName('redacted.redacted.ts.net', DAY), 'parley-recovery-key-redacted-2026-12-20.txt');
  assert.equal(recoveryKeyFileName('127.0.0.1', DAY), 'parley-recovery-key-box-2026-12-20.txt');
});

test('file text: the key, what it is for, and the restore command', () => {
  const t = recoveryKeyFileText(KEY, 'redacted.example', DAY);
  assert.match(t, new RegExp(`^    ${KEY}$`, 'm'));
  assert.equal(t.split(KEY).length, 2, 'the key appears once');
  assert.match(t, /Without it no\s+backup can be restored/);
  assert.match(t, /--entrypoint \/usr\/local\/bin\/parley-box-restore <image> --from \/restore\/repo latest/);
  assert.match(t, /PARLEY_RECOVERY_KEY/);
  assert.match(t, /Box:\s+redacted/);
});
