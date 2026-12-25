// One floating surface for live calls and invited meeting agents.
import { tickSpeech } from '../../transcript/store.ts';
import { levelProbe } from '../shared/platform.ts';
import { getAgentLabel } from '../../config.ts';
import { icon } from '../../ui/icons.ts';
import * as geo from './presenceGeometry.ts';
import type { Corner, Point, Size } from './presenceGeometry.ts';

const CORNER_KEY = 'parley.selfViewCorner';
const DRAG_SLOP_PX = 5;
const SIZE_KEY = 'parley.presenceExpanded';

export const SNAPSHOT_NOTE = 'The voice model sees one snapshot a second from your camera, not video. The agent gets the last few when it is asked something.';

export interface CameraActions {
  switchCamera: (deviceId?: string) => void;
}

let root: HTMLElement | null = null;
let videoEl: HTMLVideoElement | null = null;
let actions: CameraActions | null = null;
let corner: Corner = geo.DEFAULT_CORNER;
let minimized = false;
let pos: Point | null = null;
let size: Size = { w: 160, h: 120 };
let owner: 'call' | 'meeting' | null = null;
let toggleCamera: () => void;
let stateLabel = '';
let warning = false;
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
  let top = Math.max(vv?.offsetTop ?? 0, header ? header.getBoundingClientRect().bottom : 0, safeTop());
  // Leave a short opening system line (e.g. new chat) readable on phones.
  const first = document.querySelector('#transcript .line') as HTMLElement | null;
  if (vw < 600 && first?.classList.contains('system')) {
    const bottom = first.getBoundingClientRect().bottom;
    if (bottom > top && bottom < top + 72) top = bottom;
  }
  let cTop = vh;
  for (const sel of ['.composer', '#call-pill', '#capture-pill']) {
    const el = document.querySelector(sel) as HTMLElement | null;
    if (!el || el.hidden || el.offsetParent === null) continue;
    const r = el.getBoundingClientRect();
    if (r.height > 0) cTop = Math.min(cTop, r.top);
  }
  const keyboardTop = vv ? vv.offsetTop + vv.height : vh;
  // On a desktop the side rails / drawers are not free: keep to the main column.
  return geo.freeArea({ w: vw, h: vh }, top, Math.min(cTop, keyboardTop), geo.EDGE_MARGIN,
    document.getElementById('transcript')?.getBoundingClientRect());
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
  el.id = 'agent-presence';
  el.className = 'self-view';
  el.setAttribute('role', 'group');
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
  seen.innerHTML = '<span class="self-view-seen-text"></span>';
  const controls = document.createElement('div');
  controls.className = 'self-view-controls';
  const sw = btn('self-view-switch', 'Switch camera', 'cameraSwitch');
  sw.hidden = true;
  const camera = btn('live-cam-btn', 'Turn camera on', 'videoCall');
  camera.onclick = () => toggleCamera();
  controls.append(camera, sw);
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
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'presence-toggle';
  toggle.innerHTML = icon('liveCall');
  const dot = document.createElement('span');
  dot.className = 'live-rec-dot';
  dot.setAttribute('role', 'status');
  const idle = document.createElement('div');
  idle.className = 'live-idle';
  idle.hidden = true;
  idle.setAttribute('role', 'alert');
  idle.innerHTML = '<span class="live-idle-text"></span><button type="button" class="live-idle-keep">Keep going</button>';
  el.addEventListener('click', e => {
    // composedPath, not target.closest: a control may repaint its own glyph
    // while handling the click (the camera button does when the camera
    // stops), detaching the target before the click bubbles here.
    if (e.composedPath().some(n => n instanceof Element && n.matches('.self-view-controls, .live-idle'))) return;
    if (!dragMoved || e.detail === 0) {
      minimized = !minimized;
      try { localStorage.setItem(SIZE_KEY, minimized ? '0' : '1'); } catch { /* session only */ }
      relayout(true);
    }
  });
  el.append(v, toggle, seen, controls, dot, idle);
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
    if (t.closest('.self-view-btn, .live-idle')) return;           // a control, not a drag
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
  const aspect = videoEl?.srcObject && videoEl.videoWidth && videoEl.videoHeight ? videoEl.videoWidth / videoEl.videoHeight : 4 / 3;
  const bounds = area();
  const desired = warning ? { w: 224, h: 146 }
    : geo.viewSize(window.innerWidth, aspect, minimized);
  size = geo.fitView(desired, bounds);
  const small = size.w <= 56;
  root.classList.toggle('minimized', small);
  const toggle = root.querySelector('button.presence-toggle')!;
  toggle.setAttribute('aria-expanded', String(!small));
  toggle.setAttribute('aria-label', small ? 'Expand' : 'Collapse');
  root.style.width = `${size.w}px`;
  root.style.height = `${size.h}px`;
  place(geo.cornerPosition(corner, size, bounds), animate);
}

function fitToViewport(): void {
  relayout();
}

function listen(on: boolean): void {
  if (on === listening) return;
  listening = on;
  const fn = fitToViewport;
  if (on) {
    window.addEventListener('resize', fn);
    window.visualViewport?.addEventListener('resize', fn);
    window.visualViewport?.addEventListener('scroll', fn);
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(fn);
      for (const el of document.querySelectorAll('.composer, #capture-pill, #transcript')) ro.observe(el);
    }
  } else {
    window.removeEventListener('resize', fn);
    window.visualViewport?.removeEventListener('resize', fn);
    window.visualViewport?.removeEventListener('scroll', fn);
    ro?.disconnect();
    ro = null;
  }
}

export type State = 'connecting' | 'listening' | 'working' | 'speaking' | 'muted' | 'reconnecting' | 'failed';

export function update(source: 'call' | 'meeting', state: State, level = 0): void {
  if (!root || owner !== source) return;
  const label = getAgentLabel() + ' ' + state;
  if (stateLabel !== label) {
    stateLabel = label;
    root.dataset.state = state;
    root.setAttribute('aria-label', label);
    root.title = label;
  }
  if (state === 'speaking') root.style.setProperty('--voice-scale', String(1 + Math.min(.55, level * 5)));
}

export function open(source: 'call' | 'meeting', camera: () => void): void {
  if (!root) root = build();
  if (owner === source) return;
  owner = source;
  toggleCamera = camera;
  root.dataset.meeting = String(source === 'meeting');
  corner = storedCorner();
  try { minimized = localStorage.getItem(SIZE_KEY) !== '1'; } catch { minimized = true; }
  root.hidden = false;
  root.dataset.corner = corner;
  update(source, 'connecting');
  recording('on', 'Recording');
  listen(true);
  preview(null);
}

export function recording(state: string, label: string): void {
  if (!root) return;
  root.dataset.recording = state;
  const dot = root.querySelector<HTMLElement>('.live-rec-dot')!;
  dot.title = label;
  dot.setAttribute('aria-label', label);
}

export function idleWarning(text: string, keep: () => void): void {
  if (!root || owner !== 'call') return;
  const idle = root.querySelector<HTMLElement>('.live-idle')!;
  idle.hidden = !text;
  idle.querySelector('.live-idle-text')!.textContent = text;
  idle.querySelector('button')!.onclick = keep;
  if (warning !== !!text) {
    warning = !!text;
    relayout();
  }
}

export function preview(stream: MediaStream | null, a: CameraActions | null = null,
  opts = { mirrored: false, canSwitch: false }): void {
  if (!root || !owner) return;
  actions = a;
  root.dataset.content = stream ? 'camera' : 'audio';
  const camera = root.querySelector<HTMLButtonElement>('.live-cam-btn')!;
  camera.setAttribute('aria-pressed', String(!!stream));
  camera.title = stream ? 'Turn camera off' : 'Turn camera on';
  camera.setAttribute('aria-label', camera.title);
  camera.innerHTML = icon(stream ? 'cameraOff' : 'videoCall');
  const v = videoEl!;
  if (v.srcObject !== stream) {
    v.srcObject = stream;
    if (stream) void v.play().catch(() => {});
    v.onloadedmetadata = () => relayout();
  }
  root.classList.toggle('mirrored', opts.mirrored);
  root.querySelector<HTMLElement>('.self-view-switch')!.hidden = !opts.canSwitch;
  relayout();
}

/** The cue: frames are (or are not) going out right now. */
export function setSending(sending: boolean, waiting = 'Saving frames…'): void {
  if (!root) return;
  root.dataset.sending = sending ? 'on' : 'off';
  const t = root.querySelector('.self-view-seen-text') as HTMLElement;
  const meeting = root.dataset.meeting === 'true';
  const text = sending ? (getAgentLabel() + ' sees') : meeting ? waiting : 'Not sending';
  if (t.textContent !== text) t.textContent = text;
  const s = root.querySelector('.self-view-seen') as HTMLElement;
  s.title = meeting ? 'One snapshot per second goes to the meeting and, when present, the invited agent.' : SNAPSHOT_NOTE;
  s.setAttribute('aria-label', sending ? s.title : meeting ? waiting : 'The camera is on, but no snapshot is going out right now.');
}

export function hide(source: 'call' | 'meeting'): void {
  if (!root || owner !== source) return;
  idleWarning('', () => {});
  owner = null;
  actions = null;
  picker.hidePopover();
  root.hidden = true;
  listen(false);
  if (videoEl) videoEl.srcObject = null;
}

export interface PresenceSignals {
  connected: boolean;
  reconnecting: boolean;
  failed: boolean;
  muted: boolean;
  working: boolean;
  speaking: boolean;
}

export function resolvePresence(source: 'meeting' | 'call', signals: PresenceSignals): State {
  if (signals.failed) return 'failed';
  if (signals.reconnecting) return 'reconnecting';
  if (!signals.connected) return 'connecting';
  if (source === 'meeting' && signals.muted) return 'muted';
  if (signals.working) return 'working';
  if (signals.speaking) return 'speaking';
  return signals.muted ? 'muted' : 'listening';
}

export function watchPresence(chat: string, stream: () => MediaStream | null,
  refresh: (sample: { level: number; audible: boolean; speaking: boolean }) => void): () => void {
  const probe = levelProbe();
  const timer = setInterval(() => {
    const level = probe(stream());
    const audible = level > 0.006;
    refresh({ level, audible, speaking: tickSpeech(chat, Date.now(), audible) });
  }, 80);
  return () => {
    clearInterval(timer);
    probe(null);
  };
}
