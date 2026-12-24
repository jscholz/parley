"""Far-end excitation for a newly opened speakerphone audio path."""


def conditioning_pcm(ms, level_dbfs, rate, *, seed=42):
    """Return mono PCM16LE with a flat then -6 dB/octave speech envelope."""
    import numpy as np

    n = rate * ms // 1000
    if n <= 0:
        return b""
    white = np.random.default_rng(seed).normal(size=n)
    gain = 500 / np.maximum(500, np.fft.rfftfreq(n, 1 / rate))
    samples = np.fft.irfft(np.fft.rfft(white) * gain, n=n)

    # Smooth local power fluctuations so the browser's short RMS meter
    # doesn't mistake a burst of quiet noise for the start of speech.
    window = np.hanning(min(n, rate // 125) | 1)
    if len(window) <= n:
        power = np.convolve(samples**2, window / window.sum(), mode="same")
        samples /= np.sqrt(np.maximum(power, 1e-12))
    samples *= 32768 * 10**(level_dbfs / 20) / np.sqrt(np.mean(samples**2))
    fade = min(rate * 150 // 1000, n // 2)
    if fade:
        ramp = np.linspace(0, 1, fade)
        samples[:fade] *= ramp
        samples[-fade:] *= ramp[::-1]
    return np.rint(samples).clip(-32768, 32767).astype("<i2").tobytes()
