import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { discoverScenarios, selectScenarios, shardNames } from '../scripts/smoke-inventory.mjs';

test('serial and isolated shards use exported metadata and execute each selected name once', async t => {
  const dir = mkdtempSync(join(import.meta.dirname, 'smoke-inventory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  function scenario(file: string, exports: string) {
    writeFileSync(join(dir, file), exports + '\nexport default function run() {}');
  }
  scenario('original.mjs', `
    const status = 'implemented';
    export { status as STATUS };
    export const NAME = 'chip';
    export const BACKEND = 'mocked';
  `);
  scenario('chip-fit.mjs', "export const STATUS = 'implemented'");
  scenario('stub.mjs', "export const STATUS = 'stub'");
  scenario('install.mjs', "export const STATUS = 'install-only'");
  scenario('live.mjs', "export const STATUS = 'implemented'; export const BACKEND = 'real'");
  writeFileSync(join(dir, 'helper.mjs'), "export const STATUS = 'implemented'");

  const inventory = await discoverScenarios(dir);
  assert.equal(inventory.length, 5);
  assert.equal(inventory.find(s => s.name === 'chip')?.path, join(dir, 'original.mjs'));
  assert.deepEqual(selectScenarios(inventory, ['live'], false).runnable.map(s => s.name), ['live']);
  assert.deepEqual(selectScenarios(inventory, ['live', '--mocked-only'], false).runnable, []);

  const cases: [string[], string[]][] = [
    [[], ['chip', 'chip-fit']],
    [['chip', 'fit'], ['chip', 'chip-fit']],
    [['original'], []],
    [['live'], []],
    [['--include-stubs'], ['chip', 'chip-fit', 'stub']],
    [['stu'], []],
    [['stu', '--include-stubs'], ['stub']],
    [['inst'], []],
    [['stub'], ['stub']],
    [['--include-install'], ['chip', 'chip-fit', 'install']],
    [['install'], ['install']],
  ];
  for (const [argv, expected] of cases) {
    await t.test(argv.join(' ') || 'default', () => {
      const select = (args: string[]) => selectScenarios(inventory, args, true).runnable;
      const serial = select(argv);
      const local = selectScenarios(inventory.filter(s => s.backend !== 'real'), argv, false);
      assert.deepEqual(local.runnable.map(s => s.name).sort(), expected);
      assert.deepEqual(serial.map(s => s.name).sort(), expected);
      const bins = shardNames(serial, 3, { chip: 15000 });
      const executed = bins.flatMap(names => select(['--exact-names', ...names]).map(s => s.name));
      assert.equal(new Set(executed).size, executed.length);
      assert.deepEqual(executed.sort(), expected);
    });
  }
});
