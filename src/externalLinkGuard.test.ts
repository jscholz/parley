import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { externalLinkTarget } from './externalLinkGuard.ts';

const APP = 'https://parley.example';

describe('externalLinkTarget', () => {
  it('routes http(s) links off our origin to a new tab', () => {
    assert.equal(externalLinkTarget('https://example.com/a?b=1', APP), 'https://example.com/a?b=1');
    assert.equal(externalLinkTarget('http://news.site/x', APP), 'http://news.site/x');
    assert.equal(externalLinkTarget('https://other.example/', APP), 'https://other.example/');
  });
  it('leaves same-origin, hash, and non-http links to the page', () => {
    assert.equal(externalLinkTarget('https://parley.example/?msg=1', APP), null);
    assert.equal(externalLinkTarget('?msg=abc', APP), null);
    assert.equal(externalLinkTarget('#top', APP), null);
    assert.equal(externalLinkTarget('mailto:a@b.c', APP), null);
    assert.equal(externalLinkTarget('tel:+441234', APP), null);
    assert.equal(externalLinkTarget('', APP), null);
    assert.equal(externalLinkTarget(null, APP), null);
  });
});
