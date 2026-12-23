import AVFoundation
import MediaPlayer
import SwiftUI

/// Plays a recorded meeting's audio from the server (`/api/parley/captures/<id>/audio`, which supports seeking),
/// for the player bar at the top of the meeting's transcript. Taps on the transcript's timestamps seek it.
@MainActor @Observable
final class MeetingAudio {
    static let shared = MeetingAudio()

    private(set) var captureID: String?
    private(set) var playing = false
    private(set) var position: Double = 0
    private(set) var duration: Double = 0
    private(set) var rate: Float = 1
    private(set) var failed = false

    private var player: AVPlayer?
    private var timeObserver: Any?
    private var title = ""
    private var isCall = false
    private var commandsReady = false

    func load(capture: String, title: String, api: ParleyAPI, durationHint: Double?, isCall: Bool = false) {
        guard captureID != capture else { return }
        stop()
        guard let url = api.absolute("/api/parley/captures/\(capture)/audio") else { return }
        captureID = capture
        self.title = title
        self.isCall = isCall
        duration = durationHint ?? 0
        failed = false
        let item = AVPlayerItem(url: url)
        let player = AVPlayer(playerItem: item)
        player.automaticallyWaitsToMinimizeStalling = true
        self.player = player
        timeObserver = player.addPeriodicTimeObserver(forInterval: CMTime(seconds: 0.5, preferredTimescale: 600), queue: .main) { [weak self] time in
            MainActor.assumeIsolated {
                guard let self, let item = self.player?.currentItem else { return }
                self.position = time.seconds.isFinite ? time.seconds : 0
                let d = item.duration.seconds
                if d.isFinite, d > 0 { self.duration = d }
                if item.status == .failed { self.failed = true; self.playing = false }
                self.updateNowPlaying()
            }
        }
        NotificationCenter.default.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.playing = false }
        }
    }

    func toggle() {
        guard let player else { return }
        if playing { player.pause(); playing = false; return }
        guard !CallSession.inProgress, AudioOwner.shared.current != .dictation else { return }
        // While a meeting is being recorded, its audio session is left alone and this plays through it.
        if AudioOwner.shared.current != .meeting && !NativeRecorder.shared.isRunning {
            try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
            try? AVAudioSession.sharedInstance().setActive(true)
        }
        MeetingAudio.stopOtherAudio()
        player.playImmediately(atRate: rate)
        playing = true
        prepareRemoteCommands()
    }

    func seek(to seconds: Double, play: Bool = false) {
        guard let player else { return }
        let t = max(0, duration > 0 ? min(seconds, duration) : seconds)
        player.seek(to: CMTime(seconds: t, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
        position = t
        if play && !playing { toggle() }
    }

    func skip(_ seconds: Double) { seek(to: position + seconds) }

    func cycleRate() {
        rate = rate == 1 ? 1.5 : rate == 1.5 ? 2 : 1
        if playing { player?.rate = rate }
    }

    func stop() {
        player?.pause()
        if let timeObserver { player?.removeTimeObserver(timeObserver) }
        timeObserver = nil
        player = nil
        playing = false
        position = 0
        captureID = nil
    }

    /// The reply reader and the meeting player never talk over each other.
    private static func stopOtherAudio() {
        // ReplyPlayer is owned by AudioServices; it listens for this.
        NotificationCenter.default.post(name: .parleyMeetingAudioStarted, object: nil)
    }

    private func updateNowPlaying() {
        guard captureID != nil else { return }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [
            MPMediaItemPropertyTitle: title, MPMediaItemPropertyArtist: isCall ? "Parley live call" : "Parley meeting",
            MPMediaItemPropertyPlaybackDuration: duration, MPNowPlayingInfoPropertyElapsedPlaybackTime: position,
            MPNowPlayingInfoPropertyPlaybackRate: playing ? Double(rate) : 0,
        ]
    }

    private func prepareRemoteCommands() {
        guard !commandsReady else { return }
        commandsReady = true
        let center = MPRemoteCommandCenter.shared()
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in if let self, self.captureID != nil { self.toggle() } }
            return .success
        }
        center.skipForwardCommand.preferredIntervals = [15]
        center.skipForwardCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.skip(15) }
            return .success
        }
        center.skipBackwardCommand.preferredIntervals = [15]
        center.skipBackwardCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.skip(-15) }
            return .success
        }
    }
}

extension Notification.Name {
    static let parleyMeetingAudioStarted = Notification.Name("parleyMeetingAudioStarted")
}

/// The player bar at the top of a meeting transcript: play/pause, back and forward 15 s, a scrubber, speed.
struct MeetingAudioBar: View {
    let audio: MeetingAudio
    @State private var dragging: Double?

    var body: some View {
        HStack(spacing: Theme.Space.md) {
            Button { audio.toggle() } label: {
                Image(systemName: audio.playing ? "pause.fill" : "play.fill").font(.body.weight(.semibold))
                    .foregroundStyle(Theme.Colors.onAccent).frame(width: 36, height: 36)
                    .background(Theme.Colors.accent, in: Circle())
            }
            .accessibilityLabel(audio.playing ? "Pause" : "Play")
            Button { audio.skip(-15) } label: { Image(systemName: "gobackward.15") }.accessibilityLabel("Back 15 seconds")
            VStack(spacing: 2) {
                Slider(value: Binding(get: { dragging ?? audio.position }, set: { dragging = $0 }),
                       in: 0...max(1, audio.duration)) { editing in
                    if !editing, let d = dragging { audio.seek(to: d); dragging = nil }
                }
                HStack {
                    Text(Self.clock(dragging ?? audio.position))
                    Spacer()
                    Text(audio.failed ? "Audio unavailable" : Self.clock(audio.duration))
                }
                .font(.caption2.monospacedDigit()).foregroundStyle(Theme.Colors.textSecondary)
            }
            Button { audio.skip(15) } label: { Image(systemName: "goforward.15") }.accessibilityLabel("Forward 15 seconds")
            Button { audio.cycleRate() } label: {
                Text(audio.rate == 1 ? "1×" : audio.rate == 1.5 ? "1.5×" : "2×").font(.caption.weight(.semibold).monospacedDigit()).frame(minWidth: 34)
            }
            .accessibilityLabel("Playback speed")
        }
        .buttonStyle(.plain)
        .foregroundStyle(Theme.Colors.text)
        .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.sm)
        .background(Theme.Colors.surfaceRaised)
    }

    static func clock(_ s: Double) -> String {
        let t = Int(max(0, s.isFinite ? s : 0))
        return t >= 3600 ? String(format: "%d:%02d:%02d", t / 3600, t / 60 % 60, t % 60) : String(format: "%d:%02d", t / 60, t % 60)
    }
}
