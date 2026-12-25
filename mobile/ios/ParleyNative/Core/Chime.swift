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

/// A live call's hand-over cues (src/audio/shared/feedback.ts CALL_CUES): `handover` when a question goes to the
/// agent, `answer` just before its answer is spoken. Calls only; LiveCallState decides when.
enum CallCue: String, CaseIterable {
    case handover, answer

    /// Peak of the baked PCM: about −24 dBFS, the web cue's level at the default feedback volume. Played at volume 1.
    static let peak = 0.063
    static let attack = 0.012
    static let release = 0.035

    /// Pitch, start and length in seconds; the same notes as feedback.ts callCueNotes.
    var notes: [(hz: Double, at: Double, length: Double)] {
        switch self {
        case .handover: [(hz: 294, at: 0, length: 0.15)]
        case .answer: [(hz: 494, at: 0, length: 0.09), (hz: 659, at: 0.09, length: 0.09)]
        }
    }

    var duration: Double { notes.map { $0.at + $0.length }.max() ?? 0 }

    /// Mono PCM: sine notes with linear fades in and out (no clicks), as feedback.ts scheduleCallCue renders them.
    func samples(_ sampleRate: Int) -> [Int16] {
        let rate = Double(sampleRate)
        var pcm = [Int16](repeating: 0, count: Int(ceil(duration * rate)))
        for note in notes {
            let first = Int((note.at * rate).rounded())
            let count = Int((note.length * rate).rounded())
            for i in 0..<count where first + i < pcm.count {
                let t = Double(i) / rate
                let gain = Self.peak * min(1, t / Self.attack, max(0, note.length - t) / Self.release)
                let value = sin(2 * .pi * note.hz * t) * gain
                pcm[first + i] = Int16(value * (value < 0 ? 32768 : 32767))
            }
        }
        return pcm
    }
}
