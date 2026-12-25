/**
 * @fileoverview Live dictation's microphone: the shared capture owner
 * (capture.ts — saved/default mic resolution, the silent-raw-mic reopen, the
 * wake lock, mutual exclusion) opened for owner 'dictation', and a Web Audio
 * graph that hands every block of samples to the caller from the first one.
 *
 * Nothing here touches the network: the AudioWorklet's code is inlined and
 * loaded from a Blob URL (no CSP forbids it), and if it is not running within
 * WORKLET_WAIT_MS a ScriptProcessor takes over. (Until 2026-12-25 the worklet
 * was a file under /build, which the service worker serves network-first:
 * on a slow link the recording started only once it had downloaded.)
 *
 * The AudioContext is this capture's own, created synchronously by
 * `prepareDictationContext()` inside the user's gesture, and closed with the
 * capture: the shared playback context is torn down and rebuilt on an
 * audio-route change, which would silently cut the recording. The waveform's
 * analyser lives on this same context, so a take leaves no node behind on
 * the shared one. The context is resumed whenever the browser suspends or
 * interrupts it (iOS: a call, a route change, the screen locking).
 */
import * as capture from './capture.ts';
import { log } from '../../util/log.ts';

export const DICTATION_OWNER = 'dictation';
/** As the WebRTC stream dictation asked: unprocessed speech for the recogniser
 *  (capture.ts reopens a raw mic that delivers nothing through the processed path). */
export const DICTATION_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false, noiseSuppression: false, autoGainControl: false,
};
/** The inlined worklet must be running by then, or a ScriptProcessor records. */
export const WORKLET_WAIT_MS = 300;

/** The worklet: mono at the context's rate, posted in ~1024-sample blocks
 *  (transferred); {flush:true} posts the partial block, then {flushed:true}. */
export const WORKLET_SOURCE = `
class DictationPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(1024);
    this.pos = 0;
    this.port.onmessage = (e) => {
      if (!e.data || !e.data.flush) return;
      if (this.pos) {
        const tail = this.block.slice(0, this.pos);
        this.port.postMessage(tail, [tail.buffer]);
        this.pos = 0;
      }
      this.port.postMessage({ flushed: true });
    };
  }
  process(inputs) {
    const channels = inputs[0];
    if (!channels || !channels.length) return true;
    const n = channels[0].length;
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (let c = 0; c < channels.length; c++) v += channels[c][i];
      this.block[this.pos++] = v / channels.length;
      if (this.pos === this.block.length) {
        this.port.postMessage(this.block, [this.block.buffer]);
        this.block = new Float32Array(1024);
        this.pos = 0;
      }
    }
    return true;
  }
}
registerProcessor('dictation-pcm', DictationPcmProcessor);
`;

export interface DictationCapture {
  readonly stream: MediaStream;
  readonly rate: number;
  readonly engine: 'worklet' | 'script-processor';
  /** The local level for the waveform (on this capture's own context). */
  readonly analyser: AnalyserNode | null;
  /** Deliver the samples still inside the worklet (bounded wait). */
  flush(): Promise<void>;
  close(): void;
}

/** Create (and start resuming) the capture's AudioContext. Call synchronously
 *  in the gesture; null where Web Audio is unavailable. */
export function prepareDictationContext(): AudioContext | null {
  try {
    const Ctx = (globalThis as any).AudioContext || (globalThis as any).webkitAudioContext;
    if (!Ctx) return null;
    const ctx: AudioContext = new Ctx();
    if (ctx.state !== 'running') void ctx.resume().catch(() => {});
    return ctx;
  } catch {
    return null;
  }
}

let workletUrl: string | null = null;
function inlineWorkletUrl(): string {
  if (!workletUrl) workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'text/javascript' }));
  return workletUrl;
}

const timeout = (ms: number) => new Promise<never>((_, reject) => setTimeout(() => reject(Error(`worklet not ready in ${ms} ms`)), ms));

/**
 * Open the microphone and start delivering samples (mono, at `rate`).
 * Resolves once the graph is wired. Throws (after releasing the mic and
 * closing the context) when the microphone or Web Audio is unavailable,
 * or `signal` aborts.
 */
export async function openDictationCapture(
  ctx: AudioContext | null,
  onAudio: (samples: Float32Array, rate: number) => void,
  signal?: AbortSignal,
): Promise<DictationCapture> {
  if (!ctx) throw Error('Web Audio unavailable');
  let stream: MediaStream;
  try {
    stream = await capture.acquire(DICTATION_OWNER, DICTATION_CONSTRAINTS, signal);
  } catch (e) {
    try { void ctx.close(); } catch { /* closed */ }
    throw e;
  }
  const nodes: AudioNode[] = [];
  let worklet: AudioWorkletNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let closed = false;
  let flushed: (() => void) | null = null;
  const resume = () => {
    if (closed || ctx.state === 'running' || (ctx.state as string) === 'closed') return;
    void ctx.resume().catch(() => {});
  };
  const onVisible = () => { if (document.visibilityState === 'visible') resume(); };
  const teardown = () => {
    closed = true;
    ctx.onstatechange = null;
    try { document.removeEventListener('visibilitychange', onVisible); } catch { /* no document */ }
    if (worklet) worklet.port.onmessage = null;
    if (processor) processor.onaudioprocess = null;
    for (const n of nodes) { try { n.disconnect(); } catch { /* gone */ } }
    try { void ctx.close(); } catch { /* closed */ }
    flushed?.();
  };
  try {
    ctx.onstatechange = resume;
    try { document.addEventListener('visibilitychange', onVisible); } catch { /* no document */ }
    resume();
    const rate = ctx.sampleRate;
    const source = ctx.createMediaStreamSource(stream);
    // Pulled by the destination, heard by nobody.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    nodes.push(source, sink);
    let analyser: AnalyserNode | null = null;
    try {
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      nodes.push(analyser);
    } catch { analyser = null; }
    let engine: DictationCapture['engine'] = 'worklet';
    try {
      if (!ctx.audioWorklet || typeof AudioWorkletNode === 'undefined') throw Error('no AudioWorklet');
      await Promise.race([ctx.audioWorklet.addModule(inlineWorkletUrl()), timeout(WORKLET_WAIT_MS)]);
      worklet = new AudioWorkletNode(ctx, 'dictation-pcm', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      worklet.port.onmessage = (e: MessageEvent) => {
        if (e.data instanceof Float32Array) onAudio(e.data, rate);
        else if (e.data?.flushed) flushed?.();
      };
      source.connect(worklet);
      worklet.connect(sink);
      nodes.push(worklet);
    } catch (e: any) {
      if (signal?.aborted) throw e;
      engine = 'script-processor';
      worklet = null;
      log(`dictation capture: worklet unavailable (${e?.message || e}) — ScriptProcessor fallback`);
      processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (ev) => onAudio(new Float32Array(ev.inputBuffer.getChannelData(0)), rate);
      source.connect(processor);
      processor.connect(sink);
      nodes.push(processor);
    }
    signal?.throwIfAborted();
    log(`dictation capture: ${engine} at ${rate} Hz`);
    return {
      stream, rate, engine, analyser,
      flush() {
        if (closed || !worklet) return Promise.resolve();
        return new Promise<void>((resolve) => {
          const t = setTimeout(done, 150);
          function done() { clearTimeout(t); flushed = null; resolve(); }
          flushed = done;
          try { worklet!.port.postMessage({ flush: true }); } catch { done(); }
        });
      },
      close() {
        if (closed) return;
        teardown();
        capture.release(DICTATION_OWNER);
      },
    };
  } catch (e) {
    teardown();
    capture.release(DICTATION_OWNER);
    throw e;
  }
}
