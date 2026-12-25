import { test } from 'node:test';
import * as assert from 'node:assert/strict';

test('openAuthorization: one window, opener cut, no second tab; refuses non-https', async () => {
  const opened: Array<[string, string, string]> = [];
  const popup: any = { opener: {} };
  const clicks: string[] = [];
  (globalThis as any).window = { open: (u: string, n: string, f: string) => { opened.push([u, n, f]); return popup; }, addEventListener() {}, removeEventListener() {} };
  (globalThis as any).document = { createElement: () => ({ click() { clicks.push('a'); } }), addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };
  const { openAuthorization } = await import('./integrationFlows.ts');
  await openAuthorization('https://idp.example/authorize?state=s');
  assert.equal(opened.length, 1);
  assert.doesNotMatch(opened[0][2], /noopener/);
  assert.equal(popup.opener, null);
  assert.deepEqual(clicks, []);                         // no fallback tab when the popup opened
  await assert.rejects(openAuthorization('javascript:alert(1)'));
  await assert.rejects(openAuthorization('http://evil.example\\@127.0.0.1/'));
  assert.equal(opened.length, 1);
});
