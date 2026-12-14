/**
 * @fileoverview Recorder bar — the visual row (trash button, pulse dot,
 * timer, scrolling waveform, optional send button) shared by Memo and
 * Listen modes. Pure DOM + Canvas; no MediaRecorder, no mic acquisition,
 * no transcribe wiring. Owners are mode modules (memo.ts, listen.ts)
 * that drive an `AnalyserNode` into the bar via `attachAnalyser` and
 * tear it down via `destroy`.
 *
 * Extracted from memo.ts:191-302 (renderBar + drawWaveform). The
 * algorithm — ring-buffered 40 RMS samples, one new sample every 8 rAFs
 * — is preserved verbatim so the existing memo smoke covers it.
 */
export type RecorderBar = {
  /** The root `<div class="memo-bar">` mounted into `container`. */
  el: HTMLDivElement;
  /** Wire (or rewire) the AnalyserNode the waveform reads from. The
   *  bar starts the rAF loop on first attach so the bar can mount
   *  before mic permission resolves; before then the loop draws an
   *  empty waveform. Pass `null` to detach (waveform freezes). */
  attachAnalyser(analyser: AnalyserNode | null): void;
  /** Stop the rAF + timer loops, remove the DOM node, drop callbacks. */
  destroy(): void;
};

export type RecorderBarOpts = {
  container: HTMLElement;
  insertBefore?: HTMLElement | null;
  /** Existing send-button node to relocate INTO the bar (WhatsApp-
   *  style trash/timer/wave/send on a single row). Caller restores
   *  it on exit. Pass null/undefined for modes without a send button
   *  (Listen mode). */
  sendBtn?: HTMLElement | null;
  /** Trash-button click handler — caller decides what cancel means
   *  (memo cancel, listen disarm, etc). */
  onCancel: () => void;
};

/** Bars are drawn the way the native app draws them (2026-12-14, aligned on
 *  request): thin capsules at a fixed pitch, as many as fit the width, the
 *  newest on the right; a quiet bar is a short grey stub, a voiced one rises
 *  in the accent colour. The history holds enough samples for a wide bar. */
const WAVE_HISTORY = 160;
const BAR_WIDTH = 3;
const BAR_PITCH = 6;
/** Loudness that fills the height: speech with AGC off sits around 0.05-0.15
 *  RMS (the same full scale as the native app's 0.1). */
const FULL_SCALE = 0.1;
/** Below this fraction of full scale a bar is silence: grey stub. */
const VOICED = 0.04;
/** Sample a new bar every N rAFs (slows scroll without dropping fps). */
const FRAMES_PER_SAMPLE = 8;

/** Mount a recorder bar. Caller drives audio; this module only renders. */
export function mount(opts: RecorderBarOpts): RecorderBar {
  const startTime = Date.now();
  const waveHistory = new Float32Array(WAVE_HISTORY);
  let wavePos = 0;
  let frameCount = 0;
  let analyser: AnalyserNode | null = null;
  let animFrame: number | null = null;
  let timerInterval: ReturnType<typeof setInterval> | null = null;
  let destroyed = false;
  /** Read once: a per-frame getComputedStyle forces style work 60 times a second. */
  let palette: { voiced: string; quiet: string } | null = null;

  const barEl = document.createElement('div');
  barEl.className = 'memo-bar';

  const btnTrash = document.createElement('button');
  btnTrash.className = 'memo-btn memo-trash';
  btnTrash.title = 'Discard';
  btnTrash.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 4h10M6 4V2.5h4V4M4.5 4l.5 9.5h6l.5-9.5"/></svg>`;
  btnTrash.onclick = () => { opts.onCancel(); };

  const dot = document.createElement('span');
  dot.className = 'memo-dot';

  const timerEl = document.createElement('span');
  timerEl.className = 'memo-timer';
  timerEl.textContent = '0:00';

  const canvasEl = document.createElement('canvas');
  canvasEl.className = 'memo-wave';
  canvasEl.height = 32;
  // Prevent the HTML default width=300 from being the initial drawing
  // surface — on iOS Safari that 300px leaks through flex-shrink and
  // overflows the bar past the composer's right edge. Start tiny;
  // drawWaveform's resize-on-frame loop expands it once layout settles.
  canvasEl.width = 1;

  barEl.appendChild(btnTrash);
  barEl.appendChild(dot);
  barEl.appendChild(timerEl);
  barEl.appendChild(canvasEl);
  if (opts.sendBtn) barEl.appendChild(opts.sendBtn);

  if (opts.insertBefore) {
    opts.container.insertBefore(barEl, opts.insertBefore);
  } else {
    opts.container.appendChild(barEl);
  }

  function updateTimer(): void {
    if (destroyed) return;
    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    const min = Math.floor(elapsed / 60);
    const sec = elapsed % 60;
    timerEl.textContent = `${min}:${sec.toString().padStart(2, '0')}`;
  }

  function drawWaveform(): void {
    if (destroyed) return;
    frameCount++;

    // Only push a new sample every N frames → slower scroll
    if (analyser && frameCount % FRAMES_PER_SAMPLE === 0) {
      const data = new Uint8Array(analyser.frequencyBinCount);
      analyser.getByteTimeDomainData(data);

      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / data.length);
      waveHistory[wavePos % WAVE_HISTORY] = rms;
      wavePos++;
    }

    // Draw at the screen's pixel density so the capsules stay crisp.
    const rect = canvasEl.getBoundingClientRect();
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const cssH = rect.height || canvasEl.height;
    if (rect.width > 0 && canvasEl.width !== Math.round(rect.width * dpr)) {
      canvasEl.width = Math.round(rect.width * dpr);
      canvasEl.height = Math.round(cssH * dpr);
    }

    const ctx = canvasEl.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const w = canvasEl.width / dpr;
    const h = canvasEl.height / dpr;
    ctx.clearRect(0, 0, w, h);

    if (!palette) {
      const style = getComputedStyle(document.documentElement);
      palette = {
        voiced: style.getPropertyValue('--primary').trim() || 'currentColor',
        quiet: style.getPropertyValue('--muted').trim() || 'currentColor',
      };
    }
    const count = Math.max(1, Math.min(WAVE_HISTORY, Math.floor(w / BAR_PITCH)));
    const left = w - count * BAR_PITCH + (BAR_PITCH - BAR_WIDTH) / 2;
    for (let i = 0; i < count; i++) {
      // Oldest on the left, newest at the right edge.
      const age = count - 1 - i;
      const sample = wavePos - 1 - age;
      const amp = sample >= 0 ? waveHistory[sample % WAVE_HISTORY] : 0;
      const level = Math.min(1, amp / FULL_SCALE);
      const voiced = level > VOICED;
      const barH = voiced ? Math.max(BAR_WIDTH, level * h) : BAR_WIDTH;
      ctx.globalAlpha = voiced ? 1 : 0.45;
      ctx.fillStyle = voiced ? palette.voiced : palette.quiet;
      ctx.beginPath();
      (ctx as any).roundRect(left + i * BAR_PITCH, (h - barH) / 2, BAR_WIDTH, barH, BAR_WIDTH / 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    animFrame = requestAnimationFrame(drawWaveform);
  }

  // Start rAF + timer immediately so the bar animates the moment the
  // analyser connects; before that draws an empty waveform.
  timerInterval = setInterval(updateTimer, 100);
  drawWaveform();

  return {
    el: barEl,
    attachAnalyser(a: AnalyserNode | null) {
      analyser = a;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (animFrame !== null) { cancelAnimationFrame(animFrame); animFrame = null; }
      if (timerInterval !== null) { clearInterval(timerInterval); timerInterval = null; }
      analyser = null;
      try { barEl.remove(); } catch { /* noop */ }
    },
  };
}
