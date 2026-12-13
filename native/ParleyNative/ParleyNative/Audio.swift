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
    /// The last few seconds of levels, oldest first: the scrolling waveform.
    private(set) var levels: [Double] = []
    static let waveformBars = 44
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
                    self.levels.append(self.level)
                    if self.levels.count > Self.waveformBars { self.levels.removeFirst(self.levels.count - Self.waveformBars) }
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
        levels = []
        state = .idle
        try? FileManager.default.removeItem(at: file)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

/// Reads one reply aloud. The text is cut into sentence-sized pieces, a short one first, fetched a few ahead and
/// played back to back, so speech starts within a couple of seconds however long the reply is. Audio already fetched
/// is kept, so pausing, resuming, scrubbing back and replaying do not wait again.
@MainActor @Observable
final class ReplyPlayer: NSObject, AVAudioPlayerDelegate {
    /// The message being read (playing or paused), if any.
    private(set) var playingID: Int?
    private(set) var paused = false
    /// True while waiting for audio that has not arrived yet.
    private(set) var loading = false
    /// 0…1 through the reply, by pieces: fine enough for a playhead.
    private(set) var progress: Double = 0

    private var pieces: [String] = []
    private var index = 0
    private var api: ParleyAPI?
    private var voice = ""
    private var task: Task<Void, Never>?
    private var player: AVAudioPlayer?
    private var finished: CheckedContinuation<Void, Never>?
    private var ticker: Timer?
    private var commandsReady = false
    /// Fetched audio by voice and text, most recently used last. About 12 MB is a few long replies.
    private var cache: [(key: String, data: Data)] = []
    private var fetches: [String: Task<Data, Error>] = [:]
    private let cacheLimit = 12 * 1024 * 1024

    /// Play, or pause and resume if this message is the one being read.
    func toggle(_ message: Message, api: ParleyAPI, voice: String, title: String) {
        guard playingID == message.id else { return start(message, api: api, voice: voice, title: title) }
        if paused {
            paused = false
            if let player { player.play() } else { run(from: index, offset: 0) }
        } else {
            paused = true
            player?.pause()
        }
    }

    /// Jump to a point in the reply (0…1). Lands inside the piece that covers it.
    func seek(to fraction: Double) {
        guard playingID != nil, !pieces.isEmpty else { return }
        let position = max(0, min(0.999, fraction)) * Double(pieces.count)
        paused = false
        run(from: Int(position), offset: position - Double(Int(position)))
    }

    func stop() {
        task?.cancel()
        task = nil
        ticker?.invalidate()
        ticker = nil
        player?.stop()
        player = nil
        finished?.resume()
        finished = nil
        playingID = nil
        paused = false
        loading = false
        progress = 0
        pieces = []
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func start(_ message: Message, api: ParleyAPI, voice: String, title: String) {
        stop()
        let pieces = SpeechText.chunks(SpeechText.clean(message.text))
        guard !pieces.isEmpty else { return }
        self.pieces = pieces
        self.api = api
        self.voice = voice
        playingID = message.id
        prepareRemoteCommands()
        MPNowPlayingInfoCenter.default().nowPlayingInfo = [MPMediaItemPropertyTitle: title, MPMediaItemPropertyArtist: "Parley"]
        ticker = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.updateProgress() }
        }
        run(from: 0, offset: 0)
    }

    /// Play piece `start` (from `offset` of the way through it) and everything after.
    private func run(from start: Int, offset: Double) {
        task?.cancel()
        player?.stop()
        player = nil
        finished?.resume()
        finished = nil
        index = start
        task = Task { [weak self] in
            guard let self else { return }
            do {
                let session = AVAudioSession.sharedInstance()
                try session.setCategory(.playback, mode: .spokenAudio)
                try session.setActive(true)
                for i in start..<self.pieces.count {
                    self.index = i
                    (i...(i + 2)).forEach { self.prefetch($0) }
                    if self.cached(self.pieces[i]) == nil { self.loading = true }
                    let data = try await self.audio(for: i)
                    try Task.checkCancellation()
                    self.loading = false
                    try await self.playToEnd(data, from: i == start ? offset : 0)
                    try Task.checkCancellation()
                }
                self.stop()
            } catch {
                if !Task.isCancelled { self.stop() }
            }
        }
    }

    private func key(_ text: String) -> String { voice + "|" + text }

    private func cached(_ text: String) -> Data? {
        guard let i = cache.firstIndex(where: { $0.key == key(text) }) else { return nil }
        let entry = cache.remove(at: i)
        cache.append(entry)
        return entry.data
    }

    private func prefetch(_ i: Int) {
        guard i < pieces.count, let api else { return }
        let text = pieces[i], k = key(text), voice = voice
        guard cached(text) == nil, fetches[k] == nil else { return }
        fetches[k] = Task { try await api.speech(for: text, voice: voice) }
    }

    private func audio(for i: Int) async throws -> Data {
        let text = pieces[i], k = key(text)
        if let data = cached(text) { return data }
        prefetch(i)
        guard let fetch = fetches[k] else { throw CancellationError() }
        defer { fetches[k] = nil }
        let data = try await fetch.value
        cache.append((k, data))
        while cache.reduce(0, { $0 + $1.data.count }) > cacheLimit, cache.count > 1 { cache.removeFirst() }
        return data
    }

    private func playToEnd(_ data: Data, from offset: Double) async throws {
        let player = try AVAudioPlayer(data: data)
        player.delegate = self
        if offset > 0 { player.currentTime = player.duration * offset }
        self.player = player
        guard player.play() else { return }
        await withCheckedContinuation { self.finished = $0 }
    }

    private func updateProgress() {
        guard !pieces.isEmpty else { return }
        let within = player.map { $0.duration > 0 ? $0.currentTime / $0.duration : 0 } ?? 0
        progress = min(1, (Double(index) + within) / Double(pieces.count))
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            self.finished?.resume()
            self.finished = nil
        }
    }

    /// Lock screen and headphone buttons pause and resume the reading.
    private func prepareRemoteCommands() {
        guard !commandsReady else { return }
        commandsReady = true
        let center = MPRemoteCommandCenter.shared()
        center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in if let self, self.playingID != nil, !self.paused { self.paused = true; self.player?.pause() } }
            return .success
        }
        center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor in if let self, self.playingID != nil, self.paused { self.paused = false; self.player?.play() } }
            return .success
        }
        center.stopCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.stop() }
            return .success
        }
    }
}
