import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '..');
const approval = 'Hermes wants to run a command that needs your OK';
const exceptions: Record<string, string[]> = {
  // Existing /config default, integration hint and transcript wire values.
  'server.ts': ["'hermes-gateway'"],
  'src/integrationPicker.ts': ['~/.hermes/integrations/<name>.yaml'],
  'src/transcript/reconciler.ts': ["spec.origin === 'hermes'", "spec.origin === 'hermes'", approval],
  // Preserve literal approval fixtures and checks against the reference plugin.
  'src/notifications/approvalText.test.ts': [approval],
  'proxy/parley/__tests__/notifications-dispatch.test.ts': [approval],
  'proxy/parley/__tests__/capabilities.test.ts': ['backends/hermes/plugin/parley_capabilities.py'],
  'proxy/parley/__tests__/contract-envelopes.test.ts': ['backends/hermes/plugin/parley_envelopes.py'],
  'proxy/parley/__tests__/contract-routes.test.ts': ["'backends/hermes/plugin'"],
};

test('the PWA and proxy stay agent-agnostic', () => {
  const files = ['server.ts'];
  for (const dir of ['src', 'proxy']) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isDirectory()) files.push(relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'));
    }
  }
  const violations: string[] = [];
  for (const file of files) {
    let source = readFileSync(join(root, file), 'utf8');
    // Consume each permitted occurrence once so even a duplicate fails.
    for (const literal of exceptions[file] ?? []) source = source.replace(literal, '');
    source.split('\n').forEach((line, i) => {
      if (/hermes/i.test(line)) violations.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(violations, []);
});
