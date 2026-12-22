/**
 * @fileoverview The floating self-view's geometry (presenceGeometry.ts):
 * the free area, clamping, nearest-corner snapping, sizes, and the stored
 * corner.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitView, freeArea, clampTo, nearestCorner, cornerPosition, snap, viewSize, parseCorner, DEFAULT_CORNER, EDGE_MARGIN } from './presenceGeometry.ts';

// A phone: 390×844, header bottom at 100, composer top at 720.
const phone = freeArea({ w: 390, h: 844 }, 100, 720);
const tile = { w: 120, h: 160 };

test('the free area keeps clear of the header, the composer and the edges', () => {
  assert.deepEqual(phone, { left: EDGE_MARGIN, top: 112, right: 378, bottom: 708 });
  // The keyboard is higher than the composer: it wins (the caller passes the smaller y).
  assert.deepEqual(freeArea({ w: 390, h: 844 }, 100, 420), { left: 12, top: 112, right: 378, bottom: 408 });
  // A keep-out below the screen is the screen.
  assert.equal(freeArea({ w: 390, h: 844 }, 0, 5000).bottom, 832);
  // A desktop: the main column between the rails.
  assert.deepEqual(freeArea({ w: 1280, h: 800 }, 50, 700, 12, { left: 48, right: 1232 }), { left: 60, top: 62, right: 1220, bottom: 688 });
});

test('dragging is clamped to the free area; too small an area pins top-left', () => {
  assert.deepEqual(clampTo({ x: -50, y: -50 }, tile, phone), { x: 12, y: 112 });
  assert.deepEqual(clampTo({ x: 999, y: 999 }, tile, phone), { x: 258, y: 548 });
  assert.deepEqual(clampTo({ x: 100.4, y: 300.6 }, tile, phone), { x: 100, y: 301 });
  const tiny = freeArea({ w: 390, h: 844 }, 100, 200);       // keyboard up, little room
  assert.deepEqual(clampTo({ x: 200, y: 500 }, tile, tiny), { x: 200, y: 112 }, 'never off the top');
});

test('release snaps to the nearest corner of the area', () => {
  assert.equal(nearestCorner({ x: 20, y: 120 }, tile, phone), 'top-left');
  assert.equal(nearestCorner({ x: 250, y: 120 }, tile, phone), 'top-right');
  assert.equal(nearestCorner({ x: 20, y: 540 }, tile, phone), 'bottom-left');
  assert.equal(nearestCorner({ x: 250, y: 540 }, tile, phone), 'bottom-right');
  // By the centre, not the top-left: a view just left of the middle whose centre is right of it.
  assert.equal(nearestCorner({ x: 160, y: 120 }, tile, phone), 'top-right');
  assert.deepEqual(snap({ x: 30, y: 500 }, tile, phone), { corner: 'bottom-left', at: { x: 12, y: 548 } });
  assert.deepEqual(cornerPosition('top-right', tile, phone), { x: 258, y: 112 });
  assert.deepEqual(cornerPosition('bottom-right', tile, phone), { x: 258, y: 548 });
});

test('sizes: compact on a phone, larger on a desktop, the camera’s aspect; minimized is a disc', () => {
  assert.deepEqual(viewSize(390, 3 / 4, false), { w: 120, h: 160 });
  assert.deepEqual(viewSize(390, 4 / 3, false), { w: 180, h: 135 });
  assert.deepEqual(viewSize(1280, 16 / 9, false), { w: 224, h: 126 });
  assert.deepEqual(viewSize(1280, 3 / 4, false), { w: 160, h: 213 });
  assert.deepEqual(viewSize(1280, 4 / 3, true), { w: 56, h: 56 });
  assert.deepEqual(viewSize(390, NaN, false), { w: 120, h: 160 }, 'no video yet: portrait');
  // Two 44 px controls side by side always fit.
  for (const vw of [320, 390, 800, 1440]) for (const a of [9 / 16, 3 / 4, 1, 4 / 3, 16 / 9]) {
    const s = viewSize(vw, a, false);
    assert.ok(s.w >= 2 * 44 + 12 && s.h >= 2 * 44 + 12 || s.w >= 4 * 44, `${vw} ${a} ${JSON.stringify(s)}`);
  }
});

test('the stored corner', () => {
  assert.equal(parseCorner('bottom-left'), 'bottom-left');
  assert.equal(parseCorner('middle'), DEFAULT_CORNER);
  assert.equal(parseCorner(null), DEFAULT_CORNER);
});

test('keyboard forces a temporary disc that never crosses into the composer', () => {
  for (const bottom of [140, 210, 380, 710]) {
    const area = freeArea({ w: 360, h: 720 }, 80, bottom);
    const size = fitView(viewSize(360, .5, false), area);
    assert.ok(cornerPosition('bottom-right', size, area).y + size.h <= bottom - EDGE_MARGIN);
  }
});
