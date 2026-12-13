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
                    // The peak since the last reading, not the recorder's averaged level: the average decays over
                    // a second or more, which made the bars taper off long after the voice stopped.
                    // -42 dB…-6 dB mapped to 0…1, slightly curved so quiet speech still shows.
                    let peak = max(0, min(1, (Double(recorder.peakPower(forChannel: 0)) + 42) / 36))
                    self.level = peak * peak * (3 - 2 * peak)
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

/// Reads one reply aloud, playing the speech as it downloads. The text is cut into sentence-sized pieces; each is
/// requested a little ahead of need and its sound starts on the first packets to arrive, so the wait before the
/// first word is the server's time to first byte (a few tenths of a second) rather than the whole clip. Audio that
/// has arrived is kept, so pausing, resuming, scrubbing back and replaying are immediate.
@MainActor @Observable
final class ReplyPlayer {
    /// The message being read (playing or paused), if any.
    private(set) var playingID: Int?
    private(set) var paused = false
    /// True while waiting for the first sound of the piece being played.
    private(set) var loading = false
    /// 0…1 through the reply.
    private(set) var progress: Double = 0

    private var pieces: [String] = []
    private var index = 0
    private var api: ParleyAPI?
    private var voice = ""
    private var task: Task<Void, Never>?
    private var ticker: Timer?
    private var commandsReady = false

    private let engine = AVAudioEngine()
    private let node = AVAudioPlayerNode()
    private var attached = false
    private var connectedFormat: AVAudioFormat?
    /// Bumped whenever playback restarts, so callbacks from buffers of an earlier run are ignored.
    private var generation = 0
    private var scheduledFrames: AVAudioFramePosition = 0
    private var playedFrames: AVAudioFramePosition = 0
    private var pieceSampleRate: Double = 24_000

    /// Downloads by voice and text, most recently used last: in flight or complete. About 12 MB of finished audio is kept.
    private var fetches: [(key: String, fetch: SpeechFetch)] = []
    private let cacheLimit = 12 * 1024 * 1024

    /// Play, or pause and resume if this message is the one being read.
    func toggle(_ message: Message, api: ParleyAPI, voice: String, title: String) {
        guard playingID == message.id else { return start(message, api: api, voice: voice, title: title) }
        if paused {
            paused = false
            try? engine.start()
            node.play()
        } else {
            paused = true
            node.pause()
        }
    }

    /// Jump to a point in the reply (0…1): to the piece that covers it, and to the right place inside that piece
    /// when its audio has already arrived.
    func seek(to fraction: Double) {
        guard playingID != nil, !pieces.isEmpty else { return }
        let position = max(0, min(0.999, fraction)) * Double(pieces.count)
        paused = false
        run(from: Int(position), offset: position - Double(Int(position)))
    }

    func stop() {
        generation += 1
        task?.cancel()
        task = nil
        ticker?.invalidate()
        ticker = nil
        node.stop()
        engine.stop()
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
        ticker = Timer.scheduledTimer(withTimeInterval: 0.15, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.updateProgress() }
        }
        run(from: 0, offset: 0)
    }

    /// Play piece `start` (from `offset` of the way through it, when it is already downloaded) and everything after.
    private func run(from start: Int, offset: Double) {
        generation += 1
        let run = generation
        task?.cancel()
        node.stop()
        index = start
        task = Task { [weak self] in
            guard let self else { return }
            do {
                let session = AVAudioSession.sharedInstance()
                try session.setCategory(.playback, mode: .spokenAudio)
                try session.setActive(true)
                for i in start..<self.pieces.count {
                    try Task.checkCancellation()
                    self.index = i
                    self.scheduledFrames = 0
                    self.playedFrames = 0
                    (i...(i + 2)).forEach { _ = self.fetch(for: $0) }
                    guard let fetch = self.fetch(for: i) else { break }
                    try await self.play(fetch, skipping: i == start ? offset : 0, run: run)
                }
                if self.generation == run { self.stop() }
            } catch {
                if !Task.isCancelled, self.generation == run { self.stop() }
            }
        }
    }

    /// Decode one piece as it arrives and queue the sound; returns when the last of it has been heard.
    private func play(_ fetch: SpeechFetch, skipping offset: Double, run: Int) async throws {
        let decoder = MP3StreamDecoder()
        var buffers: [AVAudioPCMBuffer] = []
        decoder.onBuffer = { buffers.append($0) }

        // Already downloaded and asked to start part-way: decode it all, then drop the part before the offset.
        if offset > 0, let whole = fetch.complete {
            decoder.feed(whole)
            let total = buffers.reduce(AVAudioFramePosition(0)) { $0 + AVAudioFramePosition($1.frameLength) }
            var toSkip = AVAudioFramePosition(Double(total) * offset)
            while let first = buffers.first, toSkip >= AVAudioFramePosition(first.frameLength) {
                toSkip -= AVAudioFramePosition(first.frameLength)
                playedFrames += AVAudioFramePosition(first.frameLength)
                scheduledFrames += AVAudioFramePosition(first.frameLength)
                buffers.removeFirst()
            }
            for buffer in buffers { try schedule(buffer, run: run) }
        } else {
            loading = true
            var read = 0
            while true {
                try Task.checkCancellation()
                let part = fetch.read(from: read)
                if !part.data.isEmpty {
                    read += part.data.count
                    decoder.feed(part.data)
                    for buffer in buffers { try schedule(buffer, run: run) }
                    buffers.removeAll(keepingCapacity: true)
                }
                if part.failed { throw URLError(.networkConnectionLost) }
                if part.finished && fetch.read(from: read).data.isEmpty { break }
                try await Task.sleep(for: .milliseconds(20))
            }
        }
        loading = false
        trimCache()
        // Wait for the queued sound to finish playing.
        while playedFrames < scheduledFrames {
            try Task.checkCancellation()
            try await Task.sleep(for: .milliseconds(30))
        }
    }

    private func schedule(_ buffer: AVAudioPCMBuffer, run: Int) throws {
        guard generation == run else { return }
        if !attached {
            engine.attach(node)
            attached = true
        }
        if connectedFormat != buffer.format {
            engine.connect(node, to: engine.mainMixerNode, format: buffer.format)
            connectedFormat = buffer.format
        }
        if !engine.isRunning { try engine.start() }
        pieceSampleRate = buffer.format.sampleRate
        let frames = AVAudioFramePosition(buffer.frameLength)
        scheduledFrames += frames
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == run else { return }
                self.playedFrames += frames
            }
        }
        if loading { loading = false }
        if !paused, !node.isPlaying { node.play() }
    }

    // MARK: Downloads

    private func fetch(for i: Int) -> SpeechFetch? {
        guard i < pieces.count, let api else { return nil }
        let key = voice + "|" + pieces[i]
        if let found = fetches.firstIndex(where: { $0.key == key }) {
            let entry = fetches.remove(at: found)
            // A download that failed is retried.
            if entry.fetch.read(from: 0).failed { entry.fetch.cancel() } else {
                fetches.append(entry)
                return entry.fetch
            }
        }
        let fetch = SpeechFetch(request: api.speechRequest(for: pieces[i], voice: voice))
        fetches.append((key, fetch))
        return fetch
    }

    private func trimCache() {
        var total = fetches.reduce(0) { $0 + ($1.fetch.complete?.count ?? 0) }
        while total > cacheLimit, fetches.count > 3 {
            let dropped = fetches.removeFirst()
            total -= dropped.fetch.complete?.count ?? 0
            dropped.fetch.cancel()
        }
    }

    private func updateProgress() {
        guard !pieces.isEmpty, index < pieces.count else { return }
        // How long this piece is: what has been queued so far, or a guess from its length while it is still arriving.
        let estimate = AVAudioFramePosition(Double(pieces[index].count) * 0.062 * pieceSampleRate)
        let total = max(scheduledFrames, estimate, 1)
        let within = min(1, Double(playedFrames) / Double(total))
        progress = min(1, (Double(index) + within) / Double(pieces.count))
    }

    /// Lock screen and headphone buttons pause and resume the reading.
    private func prepareRemoteCommands() {
        guard !commandsReady else { return }
        commandsReady = true
        let center = MPRemoteCommandCenter.shared()
        center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in if let self, self.playingID != nil, !self.paused { self.paused = true; self.node.pause() } }
            return .success
        }
        center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor in
                if let self, self.playingID != nil, self.paused { self.paused = false; try? self.engine.start(); self.node.play() }
            }
            return .success
        }
        center.stopCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.stop() }
            return .success
        }
    }
}
