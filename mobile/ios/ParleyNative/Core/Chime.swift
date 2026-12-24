import Foundation

enum Chime {
    case listening, send

    /// Mono PCM before the playback volume, matching feedback.ts's offline buffer and WAV encoder.
    static func samples(_ name: Chime, _ sampleRate: Int) -> [Int16] {
        let rate = Double(sampleRate)
        let scale = 8.0
        let duration = name == .listening ? 0.18 : 0.10
        var pcm = [Int16](repeating: 0, count: Int(ceil(duration * rate)))

        func sine(start: Double, length: Double, peak: Double, attack: Double,
                  frequency: (Double) -> Double) {
            let first = Int((start * rate).rounded())
            var cycles = 0.0
            for i in 0..<Int((length * rate).rounded()) {
                let t = Double(i) / rate
                let gain = t < attack
                    ? 0.001 * pow(peak / 0.001, t / attack)
                    : peak * pow(0.001 / peak, (t - attack) / (length - attack))
                let value = Double(Float(sin(2 * .pi * cycles) * gain))
                pcm[first + i] = Int16(value * (value < 0 ? 32768 : 32767))
                // Web Audio advances the phase after emitting each sample.
                cycles += frequency(t) / rate
            }
        }

        switch name {
        case .listening:
            sine(start: 0, length: 0.07, peak: 0.05 * scale, attack: 0.03) { _ in 440 }
            sine(start: 0.08, length: 0.08, peak: 0.06 * scale, attack: 0.03) { _ in 523 }
        case .send:
            sine(start: 0, length: 0.08, peak: 0.08 * scale, attack: 0) { min(1200, 800 + 10000 * $0) }
        }
        return pcm
    }
}
