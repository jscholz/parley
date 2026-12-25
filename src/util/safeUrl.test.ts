import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { safeBrowserUrl } from './safeUrl.ts';

test('safeBrowserUrl: https anywhere, http only on loopback, nothing else', () => {
  assert.equal(safeBrowserUrl('https://idp.example/authorize?state=x'), 'https://idp.example/authorize?state=x');
  assert.equal(safeBrowserUrl('http://127.0.0.1:8080/a'), 'http://127.0.0.1:8080/a');
  assert.equal(safeBrowserUrl('http://localhost/a'), 'http://localhost/a');
  assert.equal(safeBrowserUrl('http://[::1]:9/a'), 'http://[::1]:9/a');
  for (const bad of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', 'data:text/html,<b>x', 'file:///etc/passwd', 'shortcuts://run',
    'smb://host/share', 'tel:123', 'http://evil.example\\@127.0.0.1/', 'http://intranet.example/', 'http://10.0.0.1/', 'https://u:p@x.example/', '//x.example', '', null, 42]) {
    assert.equal(safeBrowserUrl(bad as any), null, String(bad));
  }
});
