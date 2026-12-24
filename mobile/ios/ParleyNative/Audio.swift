import AVFoundation
import MediaPlayer
import SwiftUI

/// The app's audio: dictation (record a clip, the server turns it into text) and reading replies aloud.
@MainActor @Observable
final class AudioServices {
    let dictation = Dictation()
    let player = ReplyPlayer()
    let call = CallSession()

    init() {
        // The meeting player and the reply reader never talk over each other.
        NotificationCenter.default.addObserver(forName: .parleyMeetingAudioStarted, object: nil, queue: .main) { [player] _ in
            MainActor.assumeIsolated { player.stop() }
        }
    }
    /// The reading voice and the vocabulary hints, from the synced settings.
    private(set) var voice = "aura-2-thalia-en"
    private(set) var keyterms: [String] = []
    private(set) var dictationTwoPass = true

    /// Re-read on launch, on returning to the app and on leaving Settings. A failed read keeps what was loaded
    /// before (an empty list would quietly drop the vocabulary from every dictation).
    func loadSettings(api: ParleyAPI) async {
        async let prefs = api.audioSettings()
        await call.refreshStyles(api: api)
        guard let settings = await prefs else { return }
        call.legacyStyle = settings.legacyStyle
        call.legacyVoice = settings.serverVoice
        call.legacySensitivity = settings.sensitivity
        call.voices = settings.voices
        voice = settings.voice
        keyterms = settings.keyterms
        call.legacyTranscription = settings.transcription
        dictationTwoPass = settings.twoPass
    }
}

/// Record a clip with the microphone; when stopped, the server transcribes it. Recording goes through the audio
/// engine so the same samples that are saved also drive the waveform: each bar is the loudness (RMS) of its own
/// eighth of a second, with no meter smoothing, which is how the web app's recorder bar behaves.
@MainActor @Observable
final class Dictation {
    enum State: Equatable {
        case idle
        case recording(since: Date)
        case transcribing
    }

    private(set) var state: State = .idle
    /// The last five seconds, oldest first: one value per bar, 0…1.
    private(set) var levels: [Double] = []
    private(set) var error: String?
    static let waveformBars = 40
    /// Bars per second (the web app adds one every 8 frames at 60 fps).
    private static let barsPerSecond = 7.5
    /// Loudness that fills a bar. Speech with the system's voice processing off sits around 0.05–0.15 RMS.
    private static let fullScale: Float = 0.1

    private var engine: AVAudioEngine?
    private var hardwareFormat: AVAudioFormat?
    private var inputUID: String?
    private var writer: AudioWriter?
    private let cue = RecordingCue()
    private var audible = false
    private var observers: [NSObjectProtocol] = []
    private var pendingRoutes = Set<UInt>()
    private var recovery: Task<Void, Never>?
    private var watchdog: Task<Void, Never>?
    private var interrupted = false
    private var lastAudio = Date()
    var onCaptureFailure: (() -> Void)?

    func prepareCue() {
        if state == .idle && !starting && AudioOwner.shared.current == .none { cue.prepare() }
    }
    private(set) var link: DictationLink?
    private(set) var starting = false
    private var restoreHaptics = false
    private var transcription: Task<String, Error>?
    private var cancelled = false
    private var generation = UUID()
    private let file = FileManager.default.temporaryDirectory.appendingPathComponent("parley-\(UUID()).m4a")
    var onLevel: ((Double) -> Void)?

    var isRecording: Bool { if case .recording = state { return true } else { return false } }

    func start(call: CallSession? = nil, touched: TimeInterval = ProcessInfo.processInfo.systemUptime,
               live: DictationLink? = nil, stillWanted: () -> Bool = { true }) async {
        guard state == .idle, !starting else { return }
        starting = true
        defer { starting = false }
        generation = UUID()
        let run = generation
        cancelled = false
        error = nil
        // The meeting recorder owns the microphone and the audio session while it runs.
        guard !NativeRecorder.shared.isRunning else {
            error = "Dictation is off while a meeting is being recorded."
            return
        }
        if AVAudioApplication.shared.recordPermission != .granted,
           !(await AVAudioApplication.requestRecordPermission()) {
            error = "Microphone access is off. Turn it on in Settings › Parley."
            return
        }
        guard !cancelled, stillWanted(), state == .idle, !Task.isCancelled else { return }
        if let reason = AudioOwner.shared.recordClip(self, for: call) { error = reason; return }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothHFP])
            if call == nil && Haptics.enabled && !session.allowHapticsAndSystemSoundsDuringRecording {
                try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
                restoreHaptics = true
            }
            try session.setActive(true)
            try? FileManager.default.removeItem(at: file)
            let output = try AVAudioFile(forWriting: file, settings: [
                AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1,
                AVEncoderBitRateKey: 40000,
            ], commonFormat: .pcmFormatFloat32, interleaved: false)
            link = live
            let writer = AudioWriter(file: output, buffer: live?.buffer, touched: touched, first: { [weak self] date in
                Task { @MainActor in
                    guard let self, self.generation == run, self.isRecording else { return }
                    self.state = .recording(since: date)
                }
            }, samplesPerBar: Int(16000 / Self.barsPerSecond), fullScale: Self.fullScale,
               failed: { [weak self] in
                Task { @MainActor in self?.captureFailed(run) }
            }) { [weak self] level in
                Task { @MainActor in
                    guard let self, self.generation == run else { return }
                    self.push(level)
                }
            }
            self.writer = writer
            audible = call == nil
            lastAudio = Date()
            observeInput(run)
            do { try installInput(writer) }
            catch { restartInput(run) }
            levels = []
            state = .recording(since: Date())
            if call == nil { cue.play() }
            else { Haptics.tap(.medium) }
        } catch {
            self.error = "Couldn't start recording."
            teardown()
        }
    }

    private func installInput(_ writer: AudioWriter) throws {
        let session = AVAudioSession.sharedInstance()
        guard session.isInputAvailable else { throw DictationPCM.Failure.conversion }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let hardware = input.inputFormat(forBus: 0)
        let format = input.outputFormat(forBus: 0)
        guard hardware.sampleRate > 0, hardware.channelCount > 0,
              hardware.sampleRate == format.sampleRate,
              hardware.channelCount == format.channelCount else { throw DictationPCM.Failure.conversion }
        let converter = try DictationPCM(input: format)
        writer.install(converter)
        input.installTap(onBus: 0, bufferSize: 2048, format: nil) { buffer, _ in
            writer.take(buffer, converter: converter)
        }
        self.engine = engine
        hardwareFormat = hardware
        inputUID = session.currentRoute.inputs.first?.uid
        engine.prepare()
        do { try engine.start() }
        catch {
            removeInput()
            throw error
        }
    }

    private func removeInput() {
        guard let engine else { return }
        self.engine = nil
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }

    private func routeNeedsRestart(_ raw: UInt) -> Bool {
        guard let engine, let hardwareFormat else { return false } // Already rebuilding.
        let running = engine.isRunning
        let current = running ? engine.inputNode.inputFormat(forBus: 0) : hardwareFormat
        let uid = AVAudioSession.sharedInstance().currentRoute.inputs.first?.uid
        return shouldRestartCapture(reason: (raw, uid != inputUID), engineRunning: running,
                                    formatChanged: current.sampleRate != hardwareFormat.sampleRate ||
                                        current.channelCount != hardwareFormat.channelCount)
    }

    private func observeInput(_ run: UUID) {
        let center = NotificationCenter.default
        let interruption = AVAudioSession.interruptionNotification
        for name in [Notification.Name.AVAudioEngineConfigurationChange, AVAudioSession.routeChangeNotification, interruption] {
            let token = center.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
                let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
                let reason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ?? 0
                let changed = note.object as? AVAudioEngine
                Task { @MainActor [weak changed] in
                    guard let self, self.generation == run, self.isRecording else { return }
                    if name == interruption {
                        self.interrupted = type == AVAudioSession.InterruptionType.began.rawValue
                    }
                    guard !self.interrupted else { return }
                    if name == AVAudioSession.routeChangeNotification {
                        if self.routeNeedsRestart(reason) { self.restartInput(run, route: reason) }
                        return
                    }
                    if name == .AVAudioEngineConfigurationChange {
                        guard let changed, changed === self.engine else { return }
                    }
                    self.restartInput(run)
                }
            }
            observers.append(token)
        }
        // Some devices report a successful start but supply no samples. Also
        // bound interruptions for which the system never sends an ended event.
        watchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self, self.generation == run, self.isRecording else { return }
                if Date().timeIntervalSince(self.lastAudio) > 6 {
                    self.captureFailed(run)
                    return
                }
            }
        }
    }

    private func restartInput(_ run: UUID, route: UInt? = nil) {
        // Coalesce route notifications without postponing recovery or
        // overriding a mandatory configuration/interruption restart.
        if let route {
            pendingRoutes.insert(route)
            if recovery != nil { return }
        }
        recovery?.cancel()
        recovery = Task { [weak self] in
            var delay = 150
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(delay))
                guard !Task.isCancelled, let self, self.generation == run, self.isRecording,
                      !self.interrupted, let writer = self.writer else { return }
                // The route may have settled back before the first attempt.
                let reasons = self.pendingRoutes
                self.pendingRoutes.removeAll()
                if route != nil, self.engine != nil, !reasons.contains(where: { self.routeNeedsRestart($0) }) {
                    self.recovery = nil
                    return
                }
                self.removeInput()
                do {
                    try AVAudioSession.sharedInstance().setActive(true)
                    try self.installInput(writer)
                    self.recovery = nil
                    return
                } catch {
                    // Bluetooth negotiation can outlast several attempts. The
                    // no-audio watchdog owns the deadline across all retries.
                    delay = min(delay * 2, 1200)
                }
            }
        }
    }

    private func captureFailed(_ run: UUID) {
        guard generation == run, isRecording else { return }
        error = "Microphone stopped. Recording ended."
        if let onCaptureFailure { onCaptureFailure() }
        else { teardown() }
    }

    private func push(_ level: Double) {
        guard isRecording else { return }
        lastAudio = Date()
        levels.append(level)
        onLevel?(level)
        if levels.count > Self.waveformBars { levels.removeFirst(levels.count - Self.waveformBars) }
    }

    /// Throw the recording away.
    func cancel() {
        cancelled = true
        transcription?.cancel()
        if state == .transcribing { cue.stop() }
        link?.cancel()
        link = nil
        guard isRecording else { return }
        teardown()
    }

    /// Stop and return the words. Nil if nothing was recorded or the server couldn't transcribe it (`error` says why).
    func finish(api: ParleyAPI, keyterms: [String], canReplace: () -> Bool = { true }) async -> String? {
        guard isRecording else { return nil }
        stopEngine()
        state = .transcribing
        Haptics.tap()
        if audible { await cue.finish() }
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        AudioOwner.shared.release(self)
        defer {
            transcription = nil
            link = nil
            levels = []
            state = .idle
            try? FileManager.default.removeItem(at: file)
        }
        guard !cancelled, canReplace() else { link?.cancel(); return nil }
        let words = await link?.finish()
        switch DictationFinish.action(words: words, wanted: !cancelled && canReplace()) {
        case .ignore: return nil
        case .replace(let text): return text
        case .upload: break
        }
        guard let data = try? Data(contentsOf: file), data.count > 1_000 else {
            error = "Nothing was recorded."
            return nil
        }
        do {
            let upload = Task { try await api.transcribe(data, mimeType: "audio/mp4", keyterms: keyterms) }
            transcription = upload
            let text = try await upload.value
            guard !cancelled, canReplace() else { return nil }
            if text.isEmpty { error = "No speech was heard." }
            return text.isEmpty ? nil : text
        } catch {
            if !cancelled { self.error = error.localizedDescription }
            return nil
        }
    }

    /// Stop capturing and close the file (closing is what makes it a complete, readable clip).
    private func stopEngine() {
        for token in observers { NotificationCenter.default.removeObserver(token) }
        observers.removeAll()
        interrupted = false
        pendingRoutes.removeAll()
        recovery?.cancel()
        recovery = nil
        watchdog?.cancel()
        onCaptureFailure = nil
        cue.stopStart()
        removeInput()
        writer?.close()
        writer = nil
        if restoreHaptics {
            try? AVAudioSession.sharedInstance().setAllowHapticsAndSystemSoundsDuringRecording(false)
            restoreHaptics = false
        }
    }

    private func teardown() {
        link?.cancel()
        link = nil
        stopEngine()
        cue.stop()
        levels = []
        state = .idle
        try? FileManager.default.removeItem(at: file)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        AudioOwner.shared.release(self)
    }
}

/// Only the copy and dispatch run on the tap thread. All writer state belongs to work.
private final class AudioWriter: @unchecked Sendable {
    private let work = DispatchQueue(label: "parley.dictation.writer", qos: .userInitiated)
    private var converter: DictationPCM?
    private let failed: () -> Void
    private var file: AVAudioFile?
    private let samplesPerBar: Int
    private let fullScale: Float
    private let onBar: (Double) -> Void
    private var sumOfSquares: Float = 0
    private var counted = 0

    private let queue: DictationBuffer?
    private let touched: TimeInterval
    private var first: ((Date) -> Void)?

    init(file: AVAudioFile, buffer: DictationBuffer?, touched: TimeInterval, first: @escaping (Date) -> Void,
         samplesPerBar: Int, fullScale: Float, failed: @escaping () -> Void, onBar: @escaping (Double) -> Void) {
        self.failed = failed
        self.queue = buffer
        self.touched = touched
        self.first = first
        self.file = file
        self.samplesPerBar = max(1, samplesPerBar)
        self.fullScale = fullScale
        self.onBar = onBar
    }

    func install(_ next: DictationPCM) {
        work.sync {
            drain()
            converter = next
        }
    }

    func take(_ buffer: AVAudioPCMBuffer, converter: DictationPCM) {
        guard buffer.frameLength > 0 else { return }
        let copy = DictationPCM.copy(buffer)
        work.async { [self] in
            guard self.converter === converter else { return }
            do {
                guard let copy else { throw DictationPCM.Failure.conversion }
                try write(converter.convert(copy))
            } catch {
                self.converter = nil
                failed()
            }
        }
    }

    private func drain() {
        guard let converter else { return }
        self.converter = nil
        do { try write(converter.convert(nil)) } catch { failed() }
    }

    private func write(_ buffer: AVAudioPCMBuffer) throws {
        guard let file, buffer.frameLength > 0 else { return }
        if let first {
            let ms = Int((ProcessInfo.processInfo.systemUptime - touched) * 1000)
            first(Date())
            self.first = nil
            DispatchQueue.global().async { NSLog("dictation first audio %ld ms", ms) }
        }
        try file.write(from: buffer)
        guard let samples = buffer.floatChannelData?[0] else { throw DictationPCM.Failure.conversion }
        queue?.append(UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength)), rate: 16000)
        for i in 0..<Int(buffer.frameLength) {
            sumOfSquares += samples[i] * samples[i]
            counted += 1
            if counted >= samplesPerBar {
                let rms = (sumOfSquares / Float(counted)).squareRoot()
                onBar(Double(min(1, rms / fullScale)))
                sumOfSquares = 0
                counted = 0
            }
        }
    }

    func close() {
        work.sync {
            drain()
            queue?.flush()
            file = nil          // releasing the file finishes the AAC container
        }
    }
}

/// Reads one reply aloud, playing the speech as it downloads. The text is cut into sentence-sized pieces; each is
/// requested a little ahead of need and its sound starts on the first packets to arrive, so the wait before the
/// first word is the server's time to first byte (a few tenths of a second) rather than the whole clip. Audio that
/// has arrived is kept, so pausing, resuming, scrubbing back and replaying are immediate.
@MainActor @Observable
final class ReplyPlayer {
    var refusal: String?
    private var routeObserver: NSObjectProtocol?

    private func routeAllowed() -> Bool {
        guard playingID != nil else { return false }
        if AudioOwner.shared.current == .meeting && !AudioOwner.shared.headphones {
            stop()
            refusal = AudioUse.meeting.refusal(for: .readAloud)
            return false
        }
        return true
    }

    /// The message being read (playing or paused), if any.
    private(set) var playingID: Int?
    private(set) var paused = false
    /// True while waiting for the first sound of the piece being played.
    private(set) var loading = false
    /// 0…1 through the reply.
    private(set) var progress: Double = 0

    private var pieces: [String] = []
    /// Set when the server reads the whole saved message as one stream (`/speech/<chat>/<message>`): the request
    /// for it. `pieces` is then the one prepared text, used only to estimate how long the reading is.
    private var whole: URLRequest?
    /// The reply's text as prepared for speech, kept so reading can fall back to pieces if the stream fails.
    private var prepared = ""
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
    func toggle(_ message: Message, chat: String, api: ParleyAPI, voice: String, title: String, call: CallSession? = nil) {
        guard playingID == message.id else { return start(message, chat: chat, api: api, voice: voice, title: title, call: call) }
        if paused {
            guard routeAllowed() else { return }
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
        guard playingID != nil else { return }
        if let routeObserver { NotificationCenter.default.removeObserver(routeObserver) }
        routeObserver = nil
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
        whole = nil
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        if AudioOwner.shared.current == .readAloud {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        AudioOwner.shared.release(self)
    }

    private func start(_ message: Message, chat: String, api: ParleyAPI, voice: String, title: String, call: CallSession?) {
        stop()
        let parts = ReplyPart.split(message.text)
        let cleaned = SpeechText.clean(parts.filter { !$0.locked }.map(\.text).joined(separator: "\n"))
        // A saved message is prepared and read by the server as one stream; anything else is cut up here.
        let saved = parts.contains(where: { $0.locked }) ? nil : message.key.flatMap { $0.hasPrefix("msg_") ? api.savedSpeechRequest(chat: chat, message: $0, voice: voice) : nil }
        let pieces = saved != nil ? [cleaned] : SpeechText.chunks(cleaned)
        guard !pieces.isEmpty, !cleaned.isEmpty else { return }
        refusal = AudioOwner.shared.read(self, for: call)
        guard refusal == nil else { return }
        if MeetingAudio.shared.playing { MeetingAudio.shared.toggle() }
        if AudioOwner.shared.current == .meeting {
            // VERIFY-COMPILE: Check route notification delivery while playback is paused.
            routeObserver = NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification,
                                                                     object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { _ = self?.routeAllowed() }
            }
        }
        self.pieces = pieces
        whole = saved
        prepared = cleaned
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
            guard let self, self.generation == run, self.routeAllowed() else { return }
            do {
                // While a meeting is being recorded its audio session stays as it is; replies play through it.
                if AudioOwner.shared.current != .meeting {
                    let session = AVAudioSession.sharedInstance()
                    try session.setCategory(.playback, mode: .spokenAudio)
                    try session.setActive(true)
                }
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
                guard !Task.isCancelled, self.generation == run else { return }
                // The server could not read the whole message as one stream (an older server, or the message is
                // not where it looked): read it piece by piece instead, as before.
                if self.whole != nil, self.scheduledFrames == 0, start == 0 {
                    self.whole = nil
                    self.pieces = SpeechText.chunks(self.prepared)
                    if !self.pieces.isEmpty { return self.run(from: 0, offset: 0) }
                }
                self.stop()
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
        guard generation == run, routeAllowed() else { return }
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
        let key = whole?.url?.absoluteString ?? voice + "|" + pieces[i]
        if let found = fetches.firstIndex(where: { $0.key == key }) {
            let entry = fetches.remove(at: found)
            // A download that failed is retried.
            if entry.fetch.read(from: 0).failed { entry.fetch.cancel() } else {
                fetches.append(entry)
                return entry.fetch
            }
        }
        let fetch = SpeechFetch(request: whole ?? api.speechRequest(for: pieces[i], voice: voice))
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
                if let self, self.playingID != nil, self.paused, self.routeAllowed() { self.paused = false; try? self.engine.start(); self.node.play() }
            }
            return .success
        }
        center.stopCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.stop() }
            return .success
        }
    }
}
