import AVFoundation

@MainActor
final class RecordingCue {
    private let rising = try? AVAudioPlayer(data: DictationCueData.wav(start: true))
    private let lower = try? AVAudioPlayer(data: DictationCueData.wav(start: false))

    func prepare() {
        rising?.prepareToPlay()
        lower?.prepareToPlay()
    }

    func play() {
        Haptics.tap(.medium)
        rising?.play()
    }

    func stopStart() {
        rising?.stop()
        rising?.currentTime = 0
    }

    func finish() async {
        if lower?.play() == true {
            try? await Task.sleep(for: .milliseconds(115))
        }
        stop()
    }

    func stop() {
        for player in [rising, lower] {
            player?.stop()
            player?.currentTime = 0
        }
    }
}
