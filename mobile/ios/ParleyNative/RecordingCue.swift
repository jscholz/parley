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

/// A live call's hand-over cues (CallCue), played in the call's own audio session: the app's AVAudioSession, which
/// the WebRTC call holds as play-and-record / voice chat while the call is up. The level is baked into the PCM
/// (about −24 dBFS); there is no sound setting on this phone to follow.
// VERIFY-COMPILE: AVAudioPlayer inside an active RTCAudioSession; on a device: audible (voice processing may duck
// other audio) and whether the call's echo canceller hears it (CallSession holds the microphone silent meanwhile).
@MainActor
final class CallCuePlayer {
    private var players: [CallCue: AVAudioPlayer] = [:]

    func prepare() {
        for cue in CallCue.allCases where players[cue] == nil {
            players[cue] = RecordingCue.wavPlayer(cue.samples(44100), rate: 44100)
            players[cue]?.prepareToPlay()
        }
    }

    /// True when it started playing.
    func play(_ cue: CallCue) -> Bool {
        prepare()
        guard let player = players[cue] else { return false }
        player.stop()
        player.currentTime = 0
        return player.play()
    }

    func stop() {
        for player in players.values { player.stop() }
    }
}
