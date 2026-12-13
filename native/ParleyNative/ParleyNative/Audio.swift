import AVFoundation
import MediaPlayer
import SwiftUI

/// The app's audio: dictation (record a clip, the server turns it into text) and reading replies aloud.
@MainActor @Observable
final class AudioServices {
    let dictation = Dictation()
    let player = ReplyPlayer()
    /// The reading voice and the vocabulary hints, from the synced settings.
    private(set) var voice = "aura-2-thalia-en"
    private(set) var keyterms: [String] = []

    func loadSettings(api: ParleyAPI) async {
        let settings = await api.audioSettings()
        voice = settings.voice
        keyterms = settings.keyterms
    }
}

/// Record a clip with the microphone; when stopped, the server transcribes it.
@MainActor @Observable
final class Dictation {
    enum State: Equatable {
        case idle
        case recording(since: Date)
        case transcribing
    }

    private(set) var state: State = .idle
    /// 0…1, for the level meter while recording.
    private(set) var level: Double = 0
    private(set) var error: String?
    private var recorder: AVAudioRecorder?
    private var meter: Timer?
    private var file: URL { FileManager.default.temporaryDirectory.appendingPathComponent("parley-dictation.m4a") }

    var isRecording: Bool { if case .recording = state { return true } else { return false } }

    func start() async {
        guard state == .idle else { return }
        error = nil
        guard await AVAudioApplication.requestRecordPermission() else {
            error = "Microphone access is off. Turn it on in Settings › Parley Native."
            return
        }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothHFP])
            try session.setActive(true)
            // Speech-sized AAC: small enough that a few minutes upload quickly, and a format the server accepts as is.
            let recorder = try AVAudioRecorder(url: file, settings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 22_050, AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 32_000, AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
            ])
            recorder.isMeteringEnabled = true
            guard recorder.record() else { throw NSError(domain: "Parley", code: 1) }
            self.recorder = recorder
            state = .recording(since: Date())
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            meter = Timer.scheduledTimer(withTimeInterval: 0.08, repeats: true) { [weak self] _ in
                MainActor.assumeIsolated {
                    guard let self, let recorder = self.recorder else { return }
                    recorder.updateMeters()
                    // -50 dB…0 dB mapped to 0…1.
                    self.level = max(0, min(1, (Double(recorder.averagePower(forChannel: 0)) + 50) / 50))
                }
            }
        } catch {
            self.error = "Couldn't start recording."
            teardown()
        }
    }

    /// Throw the recording away.
    func cancel() {
        guard isRecording else { return }
        recorder?.stop()
        teardown()
    }

    /// Stop and return the words. Nil if nothing was recorded or the server couldn't transcribe it (`error` says why).
    func finish(api: ParleyAPI, keyterms: [String]) async -> String? {
        guard isRecording, let recorder else { return nil }
        recorder.stop()
        meter?.invalidate()
        state = .transcribing
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        defer { teardown() }
        guard let data = try? Data(contentsOf: file), data.count > 1_000 else {
            error = "Nothing was recorded."
            return nil
        }
        do {
            let text = try await api.transcribe(data, mimeType: "audio/mp4", keyterms: keyterms)
            if text.isEmpty { error = "No speech was heard." }
            return text.isEmpty ? nil : text
        } catch {
            self.error = error.localizedDescription
            return nil
        }
    }

    private func teardown() {
        meter?.invalidate()
        meter = nil
        recorder = nil
        level = 0
        state = .idle
        try? FileManager.default.removeItem(at: file)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

/// Reads one reply aloud. The text is cut into sentence-sized pieces that are fetched a few ahead and played back to
/// back, so speech starts within a second or two however long the reply is.
@MainActor @Observable
final class ReplyPlayer: NSObject, AVAudioPlayerDelegate {
    /// The message being read, if any.
    private(set) var playingID: Int?
    /// True until the first piece of audio has arrived.
    private(set) var loading = false
    private var task: Task<Void, Never>?
    private var player: AVAudioPlayer?
    private var finished: CheckedContinuation<Void, Never>?
    private var commandsReady = false

    func toggle(_ message: Message, api: ParleyAPI, voice: String, title: String) {
        if playingID == message.id { stop() } else { play(message, api: api, voice: voice, title: title) }
    }

    func stop() {
        task?.cancel()
        task = nil
        player?.stop()
        player = nil
        finished?.resume()
        finished = nil
        playingID = nil
        loading = false
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func play(_ message: Message, api: ParleyAPI, voice: String, title: String) {
        stop()
        let pieces = SpeechText.chunks(SpeechText.clean(message.text))
        guard !pieces.isEmpty else { return }
        playingID = message.id
        loading = true
        prepareRemoteCommands()
        task = Task { [weak self] in
            // Fetch up to three pieces ahead of the one playing.
            var fetches: [Int: Task<Data, Error>] = [:]
            func fetch(_ i: Int) {
                guard i < pieces.count, fetches[i] == nil else { return }
                fetches[i] = Task { try await api.speech(for: pieces[i], voice: voice) }
            }
            defer { fetches.values.forEach { $0.cancel() } }
            do {
                let session = AVAudioSession.sharedInstance()
                try session.setCategory(.playback, mode: .spokenAudio)
                try session.setActive(true)
                MPNowPlayingInfoCenter.default().nowPlayingInfo = [MPMediaItemPropertyTitle: title, MPMediaItemPropertyArtist: "Parley"]
                for i in pieces.indices {
                    (i...(i + 2)).forEach(fetch)
                    let data = try await fetches[i]!.value
                    try Task.checkCancellation()
                    guard let self else { return }
                    self.loading = false
                    try await self.playToEnd(data)
                    try Task.checkCancellation()
                }
            } catch {}
            if !Task.isCancelled { self?.stop() }
        }
    }

    private func playToEnd(_ data: Data) async throws {
        let player = try AVAudioPlayer(data: data)
        player.delegate = self
        self.player = player
        guard player.play() else { return }
        await withCheckedContinuation { self.finished = $0 }
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            self.finished?.resume()
            self.finished = nil
        }
    }

    /// Lock screen and headphone buttons: pause or stop ends the reading.
    private func prepareRemoteCommands() {
        guard !commandsReady else { return }
        commandsReady = true
        let center = MPRemoteCommandCenter.shared()
        for command in [center.pauseCommand, center.stopCommand, center.togglePlayPauseCommand] {
            command.addTarget { [weak self] _ in
                Task { @MainActor in self?.stop() }
                return .success
            }
        }
    }
}
