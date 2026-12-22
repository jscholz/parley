/**
 * @fileoverview The floating camera self-view of a video call (a duplex
 * call with the camera on; owner's spec, 2026-12-20).
 *
 *  - Rounded, draggable anywhere in the app (pointer events: mouse, pen,
 *    touch), snaps to the nearest corner on release, never under the
 *    header, the composer or the on-screen keyboard, never off-screen.
 *    The corner is remembered per device (geometry: selfViewGeometry.ts).
 *  - Switch camera (when available) and minimize appear on hover/focus or
 *    a tap. Camera on/off and End stay in the call controls.
 *  - Mirrored for a camera that faces the user; the frames sent are not.
 *  - A clear cue while frames are going out: "Agent sees · 1/s" — one
 *    snapshot a second, not video.
 *
 * It only draws and reports: liveCallPanel.ts owns the camera and the call
 * (the `actions` it is given). Strip-only TS.
 */

import { agentRoleLabel } from '../../config.ts';
import { icon } from '../../ui/icons.ts';
import * as geo from './selfViewGeometry.ts';
import type { Corner, Point, Size } from './selfViewGeometry.ts';

const CORNER_KEY = 'parley.selfViewCorner';
const DRAG_SLOP_PX = 5;
const CONTROLS_FADE_MS = 4000;

export const SEEN_TITLE = 'One snapshot a second goes to the voice model, and the last few go to the agent when it is asked something. Not video.';

export interface SelfViewActions {
  switchCamera: (deviceId?: string) => void;
}

let root: HTMLElement | null = null;
let videoEl: HTMLVideoElement | null = null;
let actions: SelfViewActions | null = null;
let corner: Corner = geo.DEFAULT_CORNER;
let minimized = false;
let pos: Point | null = null;
let size: Size = { w: 160, h: 120 };
let fadeTimer: ReturnType<typeof setTimeout> | null = null;
let listening = false;
let ro: ResizeObserver | null = null;

function storedCorner(): Corner {
  try { return geo.parseCorner(localStorage.getItem(CORNER_KEY)); } catch { return geo.DEFAULT_CORNER; }
}
function rememberCorner(c: Corner): void {
  try { localStorage.setItem(CORNER_KEY, c); } catch { /* private mode */ }
}

/** The free area right now: below the header, above the composer and the
 *  keyboard (visualViewport), inside the screen edges. */
function area(): geo.Area {
  const vv = window.visualViewport;
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = window.innerHeight;
  const header = document.querySelector('body > .header') as HTMLElement | null;
  const top = Math.max(header ? header.getBoundingClientRect().bottom : 0, safeTop());
  // The composer, and the call / recording pills that sit on top of it.
  let cTop = vh;
  for (const sel of ['.composer', '#call-pill', '#capture-pill']) {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el || el.hidden || el.offsetParent === null) continue;
    const r = el.getBoundingClientRect();
    if (r.height > 0) cTop = Math.min(cTop, r.top);
  }
  const keyboardTop = vv ? vv.offsetTop + vv.height : vh;
  // On a desktop the side rails / drawers are not free: keep to the main column.
  return geo.freeArea({ w: vw, h: vh }, top, Math.min(cTop, keyboardTop));
}

function safeTop(): number {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--safe-top');
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

function btn(cls: string, label: string, glyph: Parameters<typeof icon>[0]): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = `self-view-btn ${cls}`;
  b.setAttribute('aria-label', label);
  b.title = label;
  b.innerHTML = icon(glyph, { size: 20 });
  return b;
}

let picker: HTMLElement;
function build(): HTMLElement {
  picker = document.createElement('div');
  picker.className = 'camera-picker';
  picker.popover = 'auto';
  document.body.append(picker);
  const el = document.createElement('div');
  el.id = 'self-view';
  el.className = 'self-view';
  el.setAttribute('role', 'group');
  el.setAttribute('aria-label', 'Your camera');
  el.hidden = true;
  const v = document.createElement('video');
  v.className = 'self-view-video';
  v.muted = true;
  v.playsInline = true;
  v.autoplay = true;
  v.setAttribute('aria-hidden', 'true');
  const seen = document.createElement('div');
  seen.className = 'self-view-seen';
  seen.setAttribute('role', 'status');
  seen.title = SEEN_TITLE;
  seen.innerHTML = '<span class="self-view-seen-dot" aria-hidden="true"></span><span class="self-view-seen-text"></span>';
  const controls = document.createElement('div');
  controls.className = 'self-view-controls';
  const sw = btn('self-view-switch', 'Switch camera', 'cameraSwitch');
  sw.hidden = true;
  const min = btn('self-view-min', 'Minimize', 'minimize');
  sw.addEventListener('click', async e => {
    e.stopPropagation();
    if (picker.matches(':popover-open')) return picker.hidePopover();
    const stream = videoEl?.srcObject as MediaStream | null;
    const cameras = (await navigator.mediaDevices.enumerateDevices().catch(() => []))
      .filter(d => d.kind === 'videoinput' && d.deviceId);
    if (!stream?.active || stream !== videoEl?.srcObject) return;
    if (navigator.maxTouchPoints && cameras.length <= 2) return actions?.switchCamera();
    const current = stream.getVideoTracks()[0].getSettings().deviceId;
    picker.replaceChildren();
    cameras.forEach((camera, i) => {
      const option = document.createElement('button');
      option.type = 'button';
      const selected = current === camera.deviceId;
      option.setAttribute('aria-pressed', String(selected));
      option.textContent = (selected ? '✓ ' : '') + (camera.label || `Camera ${i + 1}`);
      option.onclick = () => {
        picker.hidePopover();
        if (!selected) actions?.switchCamera(camera.deviceId);
      };
      picker.append(option);
    });
    if (!cameras.length) return;
    picker.showPopover();
    const rect = sw.getBoundingClientRect();
    picker.style.left = Math.max(8, Math.min(rect.left, innerWidth - picker.offsetWidth - 8)) + 'px';
    picker.style.top = (rect.top > picker.offsetHeight + 8 ? rect.top - picker.offsetHeight - 4 : rect.bottom + 4) + 'px';
    picker.querySelector('button')?.focus();
  });
  min.addEventListener('click', (e) => { e.stopPropagation(); setMinimized(true); });
  controls.append(sw, min);
  // Minimized: a small disc that says the camera is on; a tap restores.
  const pip = document.createElement('button');
  pip.type = 'button';
  pip.className = 'self-view-restore';
  pip.setAttribute('aria-label', 'Camera on: show your camera');
  pip.title = 'Show your camera';
  pip.innerHTML = `${icon('videoCall', { size: 22 })}<span class="self-view-seen-dot" aria-hidden="true"></span>`;
  // Pointer capture retargets clicks to the tile. Keyboard clicks bubble here too.
  el.addEventListener('click', e => {
    if (minimized && (!dragMoved || e.detail === 0)) setMinimized(false);
  });
  el.append(v, seen, controls, pip);
  wireDrag(el);
  document.body.appendChild(el);
  videoEl = v;
  return el;
}

// ── drag + snap ──────────────────────────────────────────────────────

let dragId: number | null = null;
let dragStart: Point = { x: 0, y: 0 };
let dragFrom: Point = { x: 0, y: 0 };
let dragMoved = false;

function wireDrag(el: HTMLElement): void {
  el.addEventListener('pointerdown', (e) => {
    e.stopPropagation(); // Dragging the tile must not swipe a drawer open.
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const t = e.target as HTMLElement;
    if (t.closest('.self-view-btn')) return;           // a control, not a drag
    dragId = e.pointerId;
    dragStart = { x: e.clientX, y: e.clientY };
    dragFrom = pos || { x: 0, y: 0 };
    dragMoved = false;
    try { el.setPointerCapture(e.pointerId); } catch { /* synthetic pointers */ }
  });
  el.addEventListener('pointermove', (e) => {
    if (dragId !== e.pointerId) return;
    const dx = e.clientX - dragStart.x;
    const dy = e.clientY - dragStart.y;
    if (!dragMoved && Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
    if (!dragMoved) { dragMoved = true; el.classList.add('dragging'); }
    e.preventDefault();
    place(geo.clampTo({ x: dragFrom.x + dx, y: dragFrom.y + dy }, size, area()), false);
  });
  const end = (e: PointerEvent) => {
    if (dragId !== e.pointerId) return;
    dragId = null;
    el.classList.remove('dragging');
    try { el.releasePointerCapture(e.pointerId); } catch { /* already */ }
    if (dragMoved) {
      const s = geo.snap(pos || dragFrom, size, area());
      corner = s.corner;
      rememberCorner(corner);
      el.dataset.corner = corner;
      place(s.at, true);
      // The click that follows a drag must not restore / toggle.

    } else if (!minimized) {
      toggleControls();
    }
  };
  el.addEventListener('pointerup', end);
  el.addEventListener('pointercancel', end);
}

function place(p: Point, animate: boolean): void {
  if (!root) return;
  pos = p;
  root.classList.toggle('snapping', animate);
  root.style.transform = `translate3d(${p.x}px, ${p.y}px, 0)`;
}

/** Fit the view to the free area again (resize, rotation, keyboard, the
 *  composer growing), in its corner. */
function relayout(animate = false): void {
  if (!root || root.hidden) return;
  const aspect = videoEl && videoEl.videoWidth && videoEl.videoHeight ? videoEl.videoWidth / videoEl.videoHeight : 4 / 3;
  size = geo.viewSize(document.documentElement.clientWidth || window.innerWidth, aspect, minimized);
  root.style.width = `${size.w}px`;
  root.style.height = `${size.h}px`;
  place(geo.cornerPosition(corner, size, area()), animate);
}

function listen(on: boolean): void {
  if (on === listening) return;
  listening = on;
  const fn = () => relayout(false);
  if (on) {
    window.addEventListener('resize', fn);
    window.visualViewport?.addEventListener('resize', fn);
    window.visualViewport?.addEventListener('scroll', fn);
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(fn);
      for (const el of document.querySelectorAll('.composer, #capture-pill')) ro.observe(el);
    }
    (listen as any).fn = fn;
  } else {
    const f = (listen as any).fn as (() => void) | undefined;
    if (f) {
      window.removeEventListener('resize', f);
      window.visualViewport?.removeEventListener('resize', f);
      window.visualViewport?.removeEventListener('scroll', f);
    }
    ro?.disconnect();
    ro = null;
  }
}

// ── controls ─────────────────────────────────────────────────────────

function toggleControls(force?: boolean): void {
  if (!root) return;
  const show = force ?? root.dataset.controls !== 'shown';
  root.dataset.controls = show ? 'shown' : 'auto';
  if (fadeTimer) clearTimeout(fadeTimer);
  if (show) fadeTimer = setTimeout(() => { if (root) root.dataset.controls = 'auto'; }, CONTROLS_FADE_MS);
}

export function setMinimized(on: boolean): void {
  minimized = on;
  if (!root) return;
  root.classList.toggle('minimized', on);
  root.setAttribute('aria-label', on ? 'Your camera (minimized)' : 'Your camera');
  relayout(true);
  if (!on) toggleControls(true);
}

// ── API ──────────────────────────────────────────────────────────────

/** Show the self-view for `stream`. Idempotent; a new stream (camera
 *  switch) replaces the old one in place. */
export function show(stream: MediaStream, a: SelfViewActions, opts: { mirrored: boolean; canSwitch: boolean; meeting?: boolean }): void {
  actions = a;
  if (!root) root = build();
  root.dataset.meeting = String(!!opts.meeting);
  const v = videoEl!;
  if (v.srcObject !== stream) {
    v.srcObject = stream;
    void v.play().catch(() => { /* muted autoplay */ });
    v.onloadedmetadata = () => relayout(false);
  }
  root.classList.toggle('mirrored', opts.mirrored);
  (root.querySelector('.self-view-switch') as HTMLElement).hidden = !opts.canSwitch;
  if (root.hidden) {
    corner = storedCorner();
    minimized = false;
    root.classList.remove('minimized');
    root.hidden = false;
    root.dataset.corner = corner;
    listen(true);
    relayout(false);
    toggleControls(true);
  }
}

/** The cue: frames are (or are not) going out right now. */
export function setSending(sending: boolean, waiting = 'Saving frames…'): void {
  if (!root) return;
  root.dataset.sending = sending ? 'on' : 'off';
  const t = root.querySelector('.self-view-seen-text') as HTMLElement;
  const meeting = root.dataset.meeting === 'true';
  const text = sending ? (meeting ? 'Meeting · 1/s' : agentRoleLabel() + ' sees · 1/s') : meeting ? waiting : 'Not sending';
  if (t.textContent !== text) t.textContent = text;
  const s = root.querySelector('.self-view-seen') as HTMLElement;
  s.title = meeting ? 'One snapshot per second goes to the meeting and, when present, the invited agent.' : SEEN_TITLE;
  s.setAttribute('aria-label', sending ? s.title : meeting ? waiting : 'The camera is on, but no snapshot is going out right now.');
}

export function hide(): void {
  if (!root) return;
  picker.hidePopover();
  root.hidden = true;
  listen(false);
  if (videoEl) videoEl.srcObject = null;
  if (fadeTimer) { clearTimeout(fadeTimer); fadeTimer = null; }
}

export function isShown(): boolean { return !!root && !root.hidden; }

/** Test seam: where the view is and how it is shown. */
export function _stateForTest(): { corner: Corner; minimized: boolean; pos: Point | null; size: Size } {
  return { corner, minimized, pos, size };
}
