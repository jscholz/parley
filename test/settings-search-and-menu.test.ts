// Settings search is a pure text filter; the footer menu's placement is pure
// geometry. Both are pinned here so the DOM wiring around them stays thin.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matches } from '../src/settings/search.ts';

test('search: every word must occur, case-insensitively, in any order', () => {
  assert.equal(matches('Chime volume loudness of audio cues', 'volume'), true);
  assert.equal(matches('Chime volume loudness of audio cues', 'CUES chime'), true);
  assert.equal(matches('Chime volume', 'chime push'), false);
  assert.equal(matches('Text size', 'siz'), true);
});

test('search: an empty query matches everything', () => {
  assert.equal(matches('anything', ''), true);
  assert.equal(matches('anything', '   '), true);
});

test('footer menu: sits above its row, left-aligned, at least as wide as the row', async () => {
  const { placeMenu } = await import('../src/sidebarMenu.ts');
  const p = placeMenu({ left: 8, top: 800, bottom: 836, width: 284 }, { width: 248, height: 200 }, { width: 1280, height: 860 });
  assert.deepEqual(p, { left: 8, top: 594, width: 284 });
});

test('footer menu: from the 48px rail it keeps its own width and stays on screen', async () => {
  const { placeMenu } = await import('../src/sidebarMenu.ts');
  const p = placeMenu({ left: 6, top: 800, bottom: 836, width: 36 }, { width: 248, height: 200 }, { width: 1280, height: 860 });
  assert.equal(p.width, 248);
  assert.equal(p.left, 8);
});

test('footer menu: a phone-width viewport clamps the width and the right edge', async () => {
  const { placeMenu } = await import('../src/sidebarMenu.ts');
  const p = placeMenu({ left: 300, top: 780, bottom: 816, width: 60 }, { width: 248, height: 180 }, { width: 320, height: 844 });
  assert.ok(p.left >= 8 && p.left + p.width <= 312, JSON.stringify(p));
});

test('footer menu: with no room above, it drops below and stays inside the viewport', async () => {
  const { placeMenu } = await import('../src/sidebarMenu.ts');
  const p = placeMenu({ left: 8, top: 40, bottom: 76, width: 200 }, { width: 248, height: 200 }, { width: 800, height: 300 });
  assert.ok(p.top >= 8 && p.top + 200 <= 292, JSON.stringify(p));
});
