import AVFoundation

@MainActor
final class RecordingCue {
    private let listening = RecordingCue.player(.listening)
    private let send = RecordingCue.player(.send)

    private static func player(_ name: Chime) -> AVAudioPlayer? {
        let rate = 44100
        let player = wavPlayer(Chime.samples(name, rate), rate: rate)
        player?.volume = 0.85 // audioFeedbackVolume default in src/settings.ts
        return player
    }

    /// 16-bit mono PCM as an in-memory WAV player.
    static func wavPlayer(_ samples: [Int16], rate: Int) -> AVAudioPlayer? {
        let byteCount = samples.count * 2
        var data = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ value: T) {
            var little = value.littleEndian
            withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
        }
        append(UInt32(36 + byteCount))
        data.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16))
        append(UInt16(1)) // PCM
        append(UInt16(1)) // mono
        append(UInt32(rate))
        append(UInt32(rate * 2))
        append(UInt16(2))
        append(UInt16(16))
        data.append(contentsOf: "data".utf8)
        append(UInt32(byteCount))
        for sample in samples { append(sample) }
        return try? AVAudioPlayer(data: data)
    }

    func prepare() {
        listening?.prepareToPlay()
        send?.prepareToPlay()
    }

    func play() {
        Haptics.tap(.medium)
        listening?.play()
    }

    func stopStart() {
        listening?.stop()
        listening?.currentTime = 0
    }

    func finish() async {
        if send?.play() == true {
            try? await Task.sleep(for: .milliseconds(115))
        }
        stop()
    }

    func stop() {
        for player in [listening, send] {
            player?.stop()
            player?.currentTime = 0
        }
    }
}
