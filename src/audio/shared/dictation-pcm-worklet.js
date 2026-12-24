/**
 * AudioWorklet for live dictation (src/audio/shared/dictationCapture.ts):
 * the microphone's samples, mixed to mono at the context's rate, posted to
 * the main thread in ~1024-sample blocks (transferred, not copied). The main
 * thread frames them into 16 kHz PCM16 (dictationPcm.ts). Runs on the audio
 * thread, so main-thread jank never drops a sample.
 */
class DictationPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._block = new Float32Array(1024);
    this._pos = 0;
  }

  process(inputs) {
    const channels = inputs[0];
    if (!channels || !channels.length) return true;
    const n = channels[0].length;
    for (let i = 0; i < n; i++) {
      let v = 0;
      for (let c = 0; c < channels.length; c++) v += channels[c][i];
      this._block[this._pos++] = v / channels.length;
      if (this._pos === this._block.length) {
        this.port.postMessage(this._block, [this._block.buffer]);
        this._block = new Float32Array(1024);
        this._pos = 0;
      }
    }
    return true;
  }
}

registerProcessor('dictation-pcm', DictationPcmProcessor);
