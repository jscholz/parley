// A video call's floating self-view (owner, 2026-12-20; src/audio/realtime/
// selfView.ts, selfViewGeometry.ts, liveCamera.ts).
//
//   1  Duplex + Camera on: a tap starts the call and the self-view floats
//      in its corner, inside the free area (under the header, above the
//      composer), mirrored for the front camera, with the "Agent sees · 1/s"
//      cue once snapshots are going out on the data channel
//   2  drag (mouse, then touch pointers) anywhere; release snaps to the
//      nearest corner; the corner is remembered on this device
//   3  switch camera (two cameras; Chromium's fake device stands in for
//      both): the back camera is asked for by id and is not mirrored
//   4  camera off: the view goes, the call stays, the bridge is told to
//      forget the frames ({type:'live-camera-off'}), the call button is an
//      audio call again
//   5  camera on again from the call panel; minimize → a small disc; tap →
//      back; End on the view hangs up
//
// The peer is the shared fake (lib-callround.mjs). No real camera: the
// fake device, with enumerateDevices reporting a front and a back camera.

import { waitForReady, resetServerSettings, pollUntil, assert } from './lib.mjs';
import { installFakePeer, upstream } from './lib-callround.mjs';

export const NAME = 'video-call-self-view';
export const DESCRIPTION = 'Video call self-view: floats in the free area, drag + corner snap (remembered), camera switch, camera off clears frames and keeps the call, minimize, end';
export const STATUS = 'implemented';
export const BACKEND = 'mocked';
export const MOBILE = 'both';

export function MOCK_SETUP(mock) { mock.setSetup({ needs_setup: false, speech: { connected: { stt: 'deepgram', tts: 'deepgram_aura', live: true } } }); }

async function fakeCameras(page) {
  await page.addInitScript(() => {
    const md = navigator.mediaDevices;
    if (!md) return;
    const realGUM = md.getUserMedia.bind(md);
    const realEnum = md.enumerateDevices.bind(md);
    (window).__TEST_GUM__ = [];
    md.enumerateDevices = async () => {
      const real = await realEnum();
      return [...real.filter((d) => d.kind !== 'videoinput'),
        { kind: 'videoinput', deviceId: 'cam-front', label: 'Front Camera', groupId: 'g' },
        ...(navigator.maxTouchPoints ? [] : [{ kind: 'videoinput', deviceId: 'external', label: 'USB', groupId: 'g' }]),
        { kind: 'videoinput', deviceId: 'cam-back', label: 'Back Camera', groupId: 'g' }];
    };
    md.getUserMedia = async (c) => {
      if (!c || !c.video) return realGUM(c);
      (window).__TEST_GUM__.push(JSON.parse(JSON.stringify(c)));
      const want = (c.video.deviceId && c.video.deviceId.exact) || 'cam-front';
      const s = await realGUM({ video: { width: 640, height: 480 }, audio: false });
      const t = s.getVideoTracks()[0];
      const orig = t.getSettings.bind(t);
      t.getSettings = () => ({ ...orig(), deviceId: want, facingMode: want === 'cam-back' ? 'environment' : 'user' });
      return s;
    };
  });
}

/** Where the view is, and the free area it must stay in. */
const where = () => {
  const v = document.getElementById('self-view');
  if (!v || v.hidden) return null;
  const r = v.getBoundingClientRect();
  const header = document.querySelector('body > .header')?.getBoundingClientRect().bottom || 0;
  let floor = window.innerHeight;
  for (const sel of ['.composer', '#call-pill']) {
    const el = document.querySelector(sel);
    if (el && !el.hidden && el.offsetParent !== null) floor = Math.min(floor, el.getBoundingClientRect().top);
  }
  return {
    x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
    vw: Math.round(document.documentElement.clientWidth),
    left: Math.round(0), header: Math.round(header), floor: Math.round(floor),
    corner: v.dataset.corner, mirrored: v.classList.contains('mirrored'), minimized: v.classList.contains('minimized'),
    sending: v.dataset.sending, seen: v.querySelector('.self-view-seen-text')?.textContent,
    canSwitch: !v.querySelector('.self-view-switch').hidden, stored: localStorage.getItem('parley.selfViewCorner'),
  };
};
const inside = (w) => w && w.x >= w.left && w.x + w.w <= w.vw && w.y >= w.header && w.y + w.h <= w.floor;
const until = (page, fn, arg, label, timeout = 8_000) => pollUntil(page, fn, arg, { timeout, label });

async function settle(page) {
  // The snap animates (~220 ms): wait until two reads agree.
  let last = '';
  for (let i = 0; i < 30; i++) {
    const w = JSON.stringify(await page.evaluate(where));
    if (w === last) return JSON.parse(w);
    last = w;
    await page.waitForTimeout(80);
  }
  return JSON.parse(last);
}

export default async function run({ page, log }) {
  await installFakePeer(page);
  await fakeCameras(page);
  await resetServerSettings(page, { realtime: true, tts: true, liveVoice: false });
  await waitForReady(page);
  await page.evaluate(() => {
    localStorage.setItem('parley.callStyle.v2', 'realtime');
    localStorage.setItem('parley.liveCamera', '1');
    localStorage.removeItem('parley.selfViewCorner');
    window.dispatchEvent(new CustomEvent('parley:settings-changed'));
  });
  await until(page, () => document.getElementById('btn-call').classList.contains('video'), undefined, 'setup: the call button is not a video call');

  // ── 1 ────────────────────────────────────────────────────────────────
  await page.evaluate(() => document.getElementById('btn-call').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, pointerId: 1 })));
  await pollUntil(page, () => !!(window).__TEST_FAKE_PC__, undefined, { label: '1: no peer connection was created' });
  await page.evaluate(() => (window).__TEST_FAKE_PC__._setConnectionState('connected'));
  await until(page, () => { const v = document.getElementById('self-view'); return !!v && !v.hidden; }, undefined, '1: the self-view never appeared');
  await until(page, () => document.getElementById('self-view').dataset.sending === 'on', undefined, '1: the "agent sees" cue never came on', 12_000);
  let w = await settle(page);
  assert(inside(w) && w.corner === 'top-right' && w.mirrored && w.canSwitch && w.seen === 'Agent sees · 1/s',
    `1: the view in the free area, top-right, mirrored, with the cue and a switch: ${JSON.stringify(w)}`);
  assert(Math.abs(w.x + w.w - (w.vw - 12)) <= 1 && Math.abs(w.y - (w.header + 12)) <= 1, `1: at the corner with a 12 px margin: ${JSON.stringify(w)}`);
  const frames = await upstream(page, 'live-frame');
  assert(frames.length > 0, '1: no snapshot went out on the data channel');
  log(`1 video call: self-view ${w.w}×${w.h} top-right in the free area, mirrored, "Agent sees · 1/s"`);

  // ── 2 ────────────────────────────────────────────────────────────────
  // Drag into the lower-left quarter and let go: a real mouse on a desktop;
  // on the phone (touch emulation sends no mouse pointers) touch pointers
  // dispatched on the view, the way the finger's arrive.
  const touch = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
  let mid;
  if (!touch) {
    await page.mouse.move(w.x + w.w / 2, w.y + w.h / 2);
    await page.mouse.down();
    for (let i = 1; i <= 8; i++) await page.mouse.move(w.x + w.w / 2 - i * (w.x - 20) / 8, w.y + w.h / 2 + i * (w.floor - 60 - w.y - w.h / 2) / 8);
    mid = await page.evaluate(where);
    await page.mouse.up();
  } else {
    mid = await page.evaluate((fl) => {
      const v = document.getElementById('self-view');
      const r = v.getBoundingClientRect();
      const at = (type, x, y) => v.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, pointerId: 40, pointerType: 'touch', clientX: x, clientY: y }));
      const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
      at('pointerdown', x0, y0);
      for (let i = 1; i <= 8; i++) at('pointermove', x0 - i * (x0 - 40) / 8, y0 + i * (fl - 80 - y0) / 8);
      const m = v.getBoundingClientRect();
      at('pointerup', 40, fl - 80);
      return { x: Math.round(m.left) };
    }, w.floor);
  }
  w = await settle(page);
  assert(mid && mid.x < w.vw / 2, `2: the view followed the pointer: ${JSON.stringify(mid)}`);
  assert(w.corner === 'bottom-left' && w.stored === 'bottom-left' && inside(w) && w.x === w.left + 12 && Math.abs(w.y + w.h - (w.floor - 12)) <= 1,
    `2: snapped bottom-left, above the composer, remembered: ${JSON.stringify(w)}`);
  // Touch pointers (dispatched on the view): drag toward the top-right.
  await page.evaluate(() => {
    const v = document.getElementById('self-view');
    const r = v.getBoundingClientRect();
    const at = (type, x, y) => v.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, isPrimary: true, pointerId: 41, pointerType: 'touch', clientX: x, clientY: y }));
    const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
    at('pointerdown', x0, y0);
    for (let i = 1; i <= 10; i++) at('pointermove', x0 + i * (window.innerWidth - x0 - 30) / 10, y0 - i * (y0 - 140) / 10);
    at('pointerup', window.innerWidth - 30, 140);
  });
  w = await settle(page);
  assert(w.corner === 'top-right' && w.stored === 'top-right' && inside(w), `2: a touch drag snaps top-right: ${JSON.stringify(w)}`);
  log('2 drag with mouse and touch: snaps to the nearest corner (bottom-left, top-right), stays in the free area, remembered');

  // ── 3 ────────────────────────────────────────────────────────────────
  await page.evaluate(() => { const v = document.getElementById('self-view'); v.dataset.controls = 'shown'; v.querySelector('.self-view-switch').click(); });
  if (!await page.evaluate(() => navigator.maxTouchPoints)) {
    await page.waitForSelector('.camera-picker:visible');
    assert(await page.locator('.camera-picker [aria-pressed=true]').textContent() === '✓ Front Camera', 'current device checked');
    await page.locator('.camera-picker button:text("Back Camera")').click();
  }
  await until(page, () => {
    const g = (window).__TEST_GUM__;
    const last = g[g.length - 1];
    return last?.video?.deviceId?.exact === 'cam-back' && !document.getElementById('self-view').classList.contains('mirrored');
  }, undefined, '3: the switch did not ask for the back camera, or kept mirroring');
  w = await settle(page);
  assert(!w.mirrored && w.corner === 'top-right', `3: back camera, not mirrored, same corner: ${JSON.stringify(w)}`);
  log('3 switch camera: the back camera by id, unmirrored');

  // ── 4 ────────────────────────────────────────────────────────────────
  await page.evaluate(() => { (window).__TEST_DC_SENDS__.length = 0; });
  await page.evaluate(() => document.querySelector('#live-call-panel .live-cam-btn').click());
  await until(page, () => document.getElementById('self-view').hidden === true, undefined, '4: the view stayed after camera off');
  const off = await upstream(page, 'live-camera-off');
  const state = await page.evaluate(async () => {
    const c = await import('/build/audio/realtime/controls.mjs');
    const cam = await import('/build/audio/realtime/liveCamera.mjs');
    return { open: c.isOpen(), mode: c.currentMode(), cam: cam.isOn(), video: document.getElementById('btn-call').classList.contains('video'), pref: localStorage.getItem('parley.liveCamera') };
  });
  assert(off.length === 1, `4: the bridge must be told to forget the frames once: ${off.length}`);
  assert(state.open && state.mode === 'live' && !state.cam && !state.video && state.pref === '0', `4: the call goes on, audio only: ${JSON.stringify(state)}`);
  log('4 camera off: view gone, {type:"live-camera-off"} sent, the call goes on as audio');

  // ── 5 ────────────────────────────────────────────────────────────────
  await page.evaluate(() => document.querySelector('#live-call-panel .live-cam-btn').click());
  await until(page, () => { const v = document.getElementById('self-view'); return !!v && !v.hidden; }, undefined, '5: the camera did not come back from the call panel');
  await page.evaluate(() => { const v = document.getElementById('self-view'); v.dataset.controls = 'shown'; v.querySelector('.self-view-min').click(); });
  w = await settle(page);
  assert(w.minimized && w.w === 56 && w.h === 56 && inside(w), `5: minimized to a disc in its corner: ${JSON.stringify(w)}`);
  await page.mouse.move(w.x + 28, w.y + 28);
  await page.mouse.down();
  await page.mouse.move(50, w.y + 28, { steps: 8 });
  await page.mouse.up();
  w = await settle(page);
  assert(w.minimized, 'Dragging the bubble must not restore it');
  await page.locator('.self-view-restore').click({ position: { x: 7, y: 28 } });
  w = await settle(page);
  assert(!w.minimized && w.w > 56 && inside(w), `5: restored: ${JSON.stringify(w)}`);
  // ONE way to end a call (owner, box round 1): the view has no hang-up;
  // the call bar's End ends the call and the view goes with it.
  const ctl = await page.evaluate(() => [...document.querySelectorAll('#self-view .self-view-controls button')].map((b) => b.className));
  assert(ctl.length === 2 && ctl[0].includes('self-view-switch') && ctl[1].includes('self-view-min'), `5: switch and minimize only: ${JSON.stringify(ctl)}`);
  await page.click('#call-pill-end');
  await until(page, async () => { const c = await import('/build/audio/realtime/controls.mjs'); return !c.isOpen() && !c.isReconnecting(); }, undefined, '5: the call bar End did not hang up');
  await until(page, () => document.getElementById('self-view').hidden === true, undefined, '5: the view stayed after the call');
  log('5 camera back on from the panel; minimize ↔ restore; no hang-up on the view; the call bar End ends the call');

  await page.evaluate(() => { (window).__TEST_FAKE_PC__ = null; localStorage.removeItem('parley.liveCamera'); });
  await resetServerSettings(page);
}
