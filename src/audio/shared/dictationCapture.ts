/**
 * @fileoverview Live dictation's microphone: the shared capture owner
 * (capture.ts — saved/default mic resolution, the silent-raw-mic reopen, the
 * wake lock, mutual exclusion) opened for owner 'dictation', and a Web Audio
 * graph that hands every block of samples to the caller from the first one.
 * An AudioWorklet does the tapping (dictation-pcm-worklet.js); only if it
 * cannot load does a ScriptProcessor stand in.
 *
 * The AudioContext is this capture's own, created synchronously by
 * `prepareDictationContext()` inside the user's gesture (so no browser holds
 * it suspended), and closed with the capture: the shared playback context
 * can be torn down and rebuilt on an audio-route change mid-dictation, which
 * would silently cut the recording.
 */
import * as capture from './capture.ts';
import { log } from '../../util/log.ts';

export const DICTATION_OWNER = 'dictation';
/** As the WebRTC stream dictation asked: unprocessed speech for the recogniser
 *  (capture.ts reopens a raw mic that delivers nothing through the processed path). */
export const DICTATION_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: false, noiseSuppression: false, autoGainControl: false,
};

export interface DictationCapture {
  readonly stream: MediaStream;
  readonly rate: number;
  readonly engine: 'worklet' | 'script-processor';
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

const WORKLET_URL = new URL('./dictation-pcm-worklet.js', import.meta.url).href;

/**
 * Open the microphone and start delivering samples (mono, at `rate`).
 * Resolves once the graph is wired: the first block follows within one
 * render quantum batch (~20 ms). Throws (after releasing the mic) when the
 * microphone or Web Audio is unavailable, or `signal` aborts.
 */
export async function openDictationCapture(
  ctx: AudioContext | null,
  onAudio: (samples: Float32Array, rate: number) => void,
  signal?: AbortSignal,
): Promise<DictationCapture> {
  if (!ctx) throw Error('Web Audio unavailable');
  const stream = await capture.acquire(DICTATION_OWNER, DICTATION_CONSTRAINTS, signal);
  const nodes: AudioNode[] = [];
  let worklet: AudioWorkletNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  const teardown = () => {
    if (worklet) worklet.port.onmessage = null;
    if (processor) processor.onaudioprocess = null;
    for (const n of nodes) { try { n.disconnect(); } catch { /* gone */ } }
    try { void ctx.close(); } catch { /* closed */ }
  };
  try {
    if (ctx.state !== 'running') void ctx.resume().catch(() => {});
    const rate = ctx.sampleRate;
    const source = ctx.createMediaStreamSource(stream);
    // Pulled by the destination, heard by nobody.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    nodes.push(source, sink);
    let engine: DictationCapture['engine'] = 'worklet';
    try {
      if (!ctx.audioWorklet) throw Error('no AudioWorklet');
      await ctx.audioWorklet.addModule(WORKLET_URL);
      worklet = new AudioWorkletNode(ctx, 'dictation-pcm', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      worklet.port.onmessage = (e: MessageEvent) => { if (e.data instanceof Float32Array) onAudio(e.data, rate); };
      source.connect(worklet);
      worklet.connect(sink);
      nodes.push(worklet);
    } catch (e: any) {
      engine = 'script-processor';
      log(`dictation capture: worklet unavailable (${e?.message || e}) — ScriptProcessor fallback`);
      processor = ctx.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = (ev) => onAudio(new Float32Array(ev.inputBuffer.getChannelData(0)), rate);
      source.connect(processor);
      processor.connect(sink);
      nodes.push(processor);
    }
    signal?.throwIfAborted();
    log(`dictation capture: ${engine} at ${rate} Hz`);
    let closed = false;
    return {
      stream, rate, engine,
      close() {
        if (closed) return;
        closed = true;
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
