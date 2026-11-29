import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scriptLabel } from './perfWatch.ts';

test('scriptLabel: a hashed build module reads as its source file', () => {
  (globalThis as any).location = { href: 'https://host.example:3001/', origin: 'https://host.example:3001' };
  assert.equal(scriptLabel('https://host.example:3001/build/transcript/reconciler.0a1b2c3d4e.mjs'), 'reconciler.ts');
  assert.equal(scriptLabel('https://host.example:3001/build/chat.bd54118c3b.mjs'), 'chat.ts');
});

test('scriptLabel: an extension content script is named as an extension', () => {
  (globalThis as any).location = { href: 'https://host.example:3001/', origin: 'https://host.example:3001' };
  assert.equal(scriptLabel('chrome-extension://kbfnbcaeplbcioakkpcpgfkobkghlhen/src/js/Grammarly.js'), 'ext:kbfnbcaeplbc/Grammarly.js');
});

test('scriptLabel: other origins keep their host; empty is labelled', () => {
  (globalThis as any).location = { href: 'https://host.example:3001/', origin: 'https://host.example:3001' };
  assert.equal(scriptLabel('https://cdn.example.org/lib/x.js'), 'cdn.example.org/x.js');
  assert.equal(scriptLabel(''), '(inline/unknown)');
});
