// Originally the Capacitor app's recorder; the Capacitor app is gone (tag cap-final), this is the only copy.
import Foundation
import os
import AVFoundation
import CryptoKit
import UIKit
import UserNotifications

/// The native meeting recorder (2026-11-16, after the LocalGlobe loss).
///
/// Records the microphone with AVAudioEngine and writes the audio to
/// self-contained ~5 s AAC segment FILES under the app sandbox as it is
/// captured. Nothing here depends on the WKWebView page being alive: with
/// `UIBackgroundModes = [audio]` iOS keeps a running input engine alive with
/// the screen locked, and the files are the recording whether or not
/// anything ever reads them. Upload is `SegmentUploader`'s job (a sealed
/// segment is handed over with a sidecar JSON describing where it goes).
///
/// Interruptions are the OS's signals, not guesses: an
/// `AVAudioSession.interruptionNotification` seals the running segment and,
/// on `.ended`, restarts the engine; an `AVAudioEngineConfigurationChange`
/// (route change, headset unplug) restarts it in place; a watchdog treats
/// five seconds without an input buffer as an interruption and keeps
/// retrying (see `MicReacquire`) until the mic is back or the user stops.
/// Every entry into `.interrupted` therefore has an owner that leaves it.
///
/// 2026-12-09 — two meetings lost again (19:04 of 39:21 recorded; 4 s of a
/// breakfast) and the trail could not even say why. What was wrong here:
///
///  1. The session was MIXABLE (`.mixWithOthers`). iOS does not let an app
///     start a mixable recording from the background, so once anything
///     stopped the engine with the phone locked, every restart failed until
///     the app was opened again. Both losses end exactly when he picked the
///     phone up. Capture now takes a NON-mixable `.playAndRecord` session,
///     the kind iOS lets a recording app re-activate after an interruption.
///  2. The category flip was dispatched to the main thread ASYNC while the
///     engine was created on this queue — against whatever category was live
///     at that instant, with the flip (a route change) landing afterwards.
///     The session is now configured synchronously, before the engine.
///  3. The session allowed Bluetooth HFP input, so a headset or glasses
///     connecting mid-meeting moved the microphone (a route change that
///     restarts the engine — see 1). A meeting is recorded with the phone's
///     own microphone; HFP is no longer offered.
///  4. Recovery only ever called `setActive(true)`: if anything had changed
///     the category (WKWebView does when the page plays audio) there was no
///     input to start and nothing put the category back.
///  5. The watchdog ignored an engine that never delivered a first buffer.
///  6. Nobody was told. A recording that cannot get the microphone back in
///     15 s now posts a local "Recording paused" notification, and every
///     transition is written to a journal (file + status + server) with the
///     reason, the OS error code, the session category, the route and
///     whether the app was in the background.
///
/// Declining a call interrupted background recording for 54 s, until the
/// app returned to the foreground. The journal showed interruption at
/// the ring, `.ended` with shouldResume 4 s later, then every re-activation
/// refused with '!int' (CannotInterruptOthers: a NON-mixable session may not
/// be activated from the background) until the app came to the front. Two
/// changes:
///  7. The session asks iOS not to be interrupted by system alerts
///     (`setPrefersNoInterruptionsFromSystemAlerts`, iOS 14.5): an incoming
///     call's ringtone no longer takes the microphone, so a declined call
///     costs nothing. Answering a call still interrupts.
///  8. A background re-activation refused with '!int' switches the session to
///     mixable for the rest of the recording (a mixable session interrupts
///     nobody, which is what iOS objects to) and retries at once. Whether iOS
///     then lets the engine start ('!rec' if not) is recorded in the journal.
///
/// 2026-12-31 — 2 min 14 s of a meeting lost with the app in front (an interruption that iOS never reported as
/// ended; 43 attempts found the session active with no input). When to try again, what is journaled and what
/// the user is told now live in `MicReacquire` (Core, tested against that journal); this class carries them out:
///  9. One timer for the next attempt, always armed while interrupted; "interruption ended", the app coming to
///     the front and a route change pull it in. Every attempt is a journal line.
/// 10. A session that keeps activating without an input is deactivated and built again (front only).
/// 11. The notice says what is true: in front, "resumes by itself"; in the background, "open Parley" — a
///     backgrounded app that is not recording is suspended about 30 s after the microphone goes, and then
///     nothing here runs until it is opened. A reminder is left with iOS for the two-minute mark.
///
/// State is reported to a delegate (the Capacitor plugin forwards it to JS
/// as events). The JS side never changes recorder state except through
/// start/stop/pause/resume/cancel.
/// Recorder → plugin callbacks (delivered on the recorder's queue).
protocol NativeRecorderDelegate: AnyObject {
    func recorder(_ r: NativeRecorder, didChange state: NativeRecorder.State, reason: String?)
    func recorder(_ r: NativeRecorder, didSeal segment: NativeRecorder.SealedSegment)
    func recorder(_ r: NativeRecorder, audioBuffers count: Int)
    func recorder(_ r: NativeRecorder, journal line: String)
}

final class NativeRecorder {
    static let shared = NativeRecorder()

    enum State: String { case recording, interrupted, paused, stopped }

    struct SealedSegment {
        let captureId: String
        let seq: Int
        let t0Ms: Int64
        let bytes: Int64
        let mime: String
        let fileURL: URL
        let metaURL: URL
    }

    struct Status {
        var state: State
        var captureId: String?
        var buffers: Int
        var lastBufferAgeMs: Int64?
        var sealed: Int
        var mime: String?
        var reason: String?
        var captureMode: MeetingCaptureMode
        var sessionCategory: String
        var route: String
        /// Times the microphone was lost, total time without it, and how
        /// long the current loss has lasted (nil while recording).
        var interruptions: Int
        var lostMs: Int64
        var interruptedForMs: Int64?
        var reacquireAttempts: Int
        var lastError: String?
        var appState: String
        var journal: [String]
    }

    weak var delegate: NativeRecorderDelegate?

    /// All recorder state is mutated on this queue. The tap callback hops
    /// onto it for everything except the write itself.
    private let queue = DispatchQueue(label: "ai.parley.recorder", qos: .userInitiated)

    private var engine: AVAudioEngine?
    private var relay: MeetingRelay?
    private var allowRelay = false
    private var generation = 0
    private var captureMode: MeetingCaptureMode = .raw
    private var converter: AVAudioConverter?
    private var processingFailed = false
    private var pinnedInput = false

    private func desiredMode(agentIncluded: Bool) -> MeetingCaptureMode {
        var available = false
        if #available(iOS 13.0, *) { available = allowRelay && !processingFailed }
        return MeetingCaptureMode.select(agentIncluded: agentIncluded, voiceProcessingAvailable: available)
    }

    func includeAgent(capture: String, completion: @escaping @MainActor (MeetingRelay?) -> Void) {
        queue.async { [self] in
            guard captureId == capture else { return }
            let next = desiredMode(agentIncluded: true)
            if next != captureMode {
                let restart = state == .recording
                // Earlier tap writes have drained on this serial queue. Seal
                // with the old format before changing graph or session.
                if restart { handleInterruptionLocked(reason: "enabling echo cancellation") }
                captureMode = next
                if restart { tryReacquireLocked(why: "enabling echo cancellation") }
                else { journalLocked("pending capture=\(next.rawValue) on resume") }
            }
            let current = relay
            Task { @MainActor in completion(current) }
        }
    }

    func withRelay(_ expected: MeetingRelay, _ action: @escaping (MeetingRelay) -> Void) {
        queue.async { [self] in
            guard relay === expected else { return }
            action(expected)
        }
    }
    private var file: AVAudioFile?
    private var fileFrames: AVAudioFrameCount = 0
    private var segmentFrames: AVAudioFrameCount = 0
    private var sampleRate: Double = 48_000
    private var channels: AVAudioChannelCount = 1

    private(set) var state: State = .stopped
    private var reason: String?
    private var captureId: String?
    private var startedAtMs: Int64 = 0
    private var segmentMs: Int = 5_000 // VERIFY-COMPILE: overwritten by start.
    private var uploadBase = ""
    private var client = "cap-recorder"
    private var seq = 0
    private var currentSeq = -1
    private var currentT0Ms: Int64 = 0
    private var currentURL: URL?
    private var buffers = 0
    private var lastBufferAt: Date?
    private var sealedCount = 0
    private var watchdog: DispatchSourceTimer?
    private var reacquire: DispatchSourceTimer?
    private var observersInstalled = false

    // Interruption accounting + evidence (2026-12-09).
    private var interruptions = 0
    private var lostMs: Int64 = 0
    /// When to try for the microphone again; `mic.isLost` is the `.interrupted` state's clock.
    private var mic = MicReacquire()
    /// Set when iOS refused to re-activate the non-mixable session from the background ('!int'); see 8 above.
    private var mixableFallback = false
    private var lastError: String?
    private var appState = "active"
    private var journalLines: [String] = []
    private var journalURL: URL?
    private var pausedNotice: DispatchWorkItem?
    private var pausedNoticeShown = false
    /// The wording on screen is the background one ("open Parley").
    private var pausedNoticeForBackground = false
    /// Background-task id; touched on the main thread only.
    private var bgTask: UIBackgroundTaskIdentifier = .invalid
    static let pausedNotificationId = "parley.recorder.paused"
    static let reminderNotificationId = "parley.recorder.paused.reminder"
    private static func now() -> TimeInterval { Date().timeIntervalSince1970 }

    /// Read without the queue on purpose: AppDelegate asks from audio
    /// session notification handlers, which may run while the recorder
    /// queue is busy. A momentarily stale answer is harmless; a deadlock
    /// is not.
    var isRunning: Bool { state != .stopped }

    // MARK: - Storage layout

    /// `<Application Support>/parley-captures/<captureId>/<seq>.m4a` plus
    /// `<seq>.json` (the upload sidecar). Application Support is backed up
    /// by default; the uploader excludes files from backup when it writes
    /// the sidecar.
    static func capturesRoot() -> URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("parley-captures", isDirectory: true)
    }

    static func captureDir(_ id: String) -> URL {
        return capturesRoot().appendingPathComponent(id, isDirectory: true)
    }

    // MARK: - Public API (any thread)

    func start(captureId: String, segmentMs: Int, startedAtMs: Int64, uploadBase: String, client: String, meetingVoice: Bool = false, agentIncluded: Bool = false) throws {
        try queue.sync {
            guard state == .stopped else { throw RecorderError.busy }
            self.captureId = captureId
            allowRelay = meetingVoice
            processingFailed = false
            captureMode = desiredMode(agentIncluded: agentIncluded)
            self.segmentMs = max(5_000, segmentMs)
            self.startedAtMs = startedAtMs
            self.uploadBase = uploadBase
            self.client = client
            self.seq = 0
            self.buffers = 0
            self.sealedCount = 0
            self.lastBufferAt = nil
            self.interruptions = 0
            self.mixableFallback = false
            self.lostMs = 0
            self.mic = MicReacquire()
            self.lastError = nil
            self.appState = "active"          // start() is a tap: the app is in front
            self.journalLines = []
            self.pausedNoticeShown = false
            let dir = NativeRecorder.captureDir(captureId)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            self.journalURL = dir.appendingPathComponent("journal.log")
            do {
                // The session FIRST, synchronously, on this queue: the engine
                // below must be built against the record session, not against
                // whatever was live while a flip sat in the main queue.
                try startSegmentLocked()
            } catch {
                journalLocked("start FAILED: \(NativeRecorder.describe(error))")
                stopEngineLocked()
                removeObservers()
                AudioSessionController.shared.endCapture()
                self.captureId = nil
                throw error
            }
            startWatchdogLocked()
            setStateLocked(.recording, reason: nil)
            journalLocked("system alerts \(NativeRecorder.alertsDoNotInterrupt ? "do not" : "may") interrupt; started rate=\(Int(sampleRate)) ch=\(channels)")
        }
    }

    /// Seal the running segment, release the mic. Returns sealed count.
    func stop() -> Int {
        return queue.sync {
            guard state != .stopped else { return sealedCount }
            lostMs += mic.end(at: Self.now())
            journalLocked("stopped sealed=\(sealedCount + (fileFrames > 0 ? 1 : 0)) interruptions=\(interruptions) lost_ms=\(lostMs)")
            sealSegmentLocked()
            tearDownLocked()
            setStateLocked(.stopped, reason: "stopped")
            return sealedCount
        }
    }

    /// Stop and DROP the running segment; already-sealed files stay for the
    /// uploader (the server tombstones the capture; their uploads park).
    func cancel() {
        queue.sync {
            guard state != .stopped else { return }
            discardSegmentLocked()
            tearDownLocked()
            setStateLocked(.stopped, reason: "cancelled")
        }
    }

    func pause() {
        queue.sync {
            guard state == .recording || state == .interrupted else { return }
            sealSegmentLocked()
            stopEngineLocked()
            stopReacquireLocked()
            // The user paused: nothing is "lost" from here, and nothing tries to record.
            lostMs += mic.end(at: Self.now())
            cancelPausedNoticeLocked(resumed: false)
            endBackgroundTask()
            setStateLocked(.paused, reason: "paused")
        }
    }

    func resume() throws {
        try queue.sync {
            guard state == .paused else { return }
            do { try startSegmentLocked() }
            catch { stopEngineLocked(); throw error }
            setStateLocked(.recording, reason: "resumed")
        }
    }

    func status() -> Status {
        return queue.sync {
            let session = AVAudioSession.sharedInstance()
            let route = session.currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ",")
            return Status(
                state: state, captureId: captureId, buffers: buffers,
                lastBufferAgeMs: lastBufferAt.map { Int64(Date().timeIntervalSince($0) * 1000) },
                sealed: sealedCount, mime: captureId == nil ? nil : "audio/mp4", reason: reason,
                captureMode: captureMode, sessionCategory: session.category.rawValue, route: route,
                interruptions: interruptions,
                lostMs: lostMs + mic.lostMs(at: Self.now()),
                interruptedForMs: mic.isLost ? mic.lostMs(at: Self.now()) : nil,
                reacquireAttempts: mic.attempts, lastError: lastError, appState: appState,
                journal: Array(journalLines.suffix(14))
            )
        }
    }

    // MARK: - Engine (queue-locked)

    /// Put the shared session into the capture configuration and activate
    /// it — synchronously, here. Non-mixable on purpose (see the header):
    /// it is what lets iOS hand the microphone back in the background.
    private func configureSessionLocked() throws {
        let session = AVAudioSession.sharedInstance()
        AudioSessionController.shared.noteCapture(active: true)
        let want = mixableFallback ? AudioSessionController.captureOptions.union(.mixWithOthers) : AudioSessionController.captureOptions
        let mode: AVAudioSession.Mode = captureMode == .voiceProcessed ? Self.processedSessionMode : .default
        if session.category != .playAndRecord || session.mode != mode || session.categoryOptions != want {
            try session.setCategory(.playAndRecord, mode: mode, options: want)
        }
        // A ringing call (or any system alert) must not take the microphone; only an answered call should.
        if #available(iOS 14.5, *), !session.prefersNoInterruptionsFromSystemAlerts {
            try? session.setPrefersNoInterruptionsFromSystemAlerts(true)
        }
        try session.setActive(true)
        if captureMode == .voiceProcessed {
            guard let mic = session.availableInputs?.first(where: { $0.portType == .builtInMic }) else {
                throw RecorderError.noInput
            }
            if session.preferredInput?.uid != mic.uid {
                try session.setPreferredInput(mic)
                pinnedInput = true
            }
        }
    }

    // Apple documents conferencing EQ and default speaker routing, not
    // guaranteed distant pickup. Both chat modes implicitly allow HFP, so
    // pin the mic above and fail back to the hardened session on HFP.
    // https://developer.apple.com/documentation/avfaudio/avaudiosession/mode-swift.struct/videochat
    private static let processedSessionMode: AVAudioSession.Mode = .videoChat

    private static func hasHFP(_ session: AVAudioSession) -> Bool {
        let route = session.currentRoute
        return (route.inputs + route.outputs).contains { $0.portType == .bluetoothHFP }
    }

    private func releaseInputLocked() {
        guard pinnedInput else { return }
        try? AVAudioSession.sharedInstance().setPreferredInput(nil)
        pinnedInput = false
    }

    private func fallbackLocked(_ reason: String) {
        releaseInputLocked()
        processingFailed = true
        captureMode = .raw
        journalLocked("capture=raw fallback: \(reason)")
    }

    private func startSegmentLocked() throws {
        let processing = captureMode == .voiceProcessed
        if processing {
            do {
                try configureSessionLocked()
                installObservers()
                try buildEngineLocked()
                try openSegmentLocked()
                journalLocked("capture=voiceProcessed")
                return
            } catch {
                stopEngineLocked()
                fallbackLocked(Self.describe(error))
            }
        }
        try configureSessionLocked()
        installObservers()
        do { try buildEngineLocked() }
        catch {
            guard allowRelay else { throw error }
            disableRelayLocked()
            try configureSessionLocked()
            try buildEngineLocked()
        }
        try openSegmentLocked()
        journalLocked("capture=raw")
    }

    private func disableRelayLocked() {
        allowRelay = false
        journalLocked("meeting voice unavailable; input only")
        let id = captureId
        Task { @MainActor in MeetingRecorder.shared.agent.unavailable(id) }
    }

    private func buildEngineLocked() throws {
        let session = AVAudioSession.sharedInstance()
        guard session.category == .playAndRecord || session.category == .record else {
            throw RecorderError.notRecordCategory(session.category.rawValue)
        }
        guard session.isInputAvailable else { throw RecorderError.noInput }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let processed = captureMode == .voiceProcessed
        if processed {
            guard #available(iOS 13.0, *) else { throw RecorderError.noInput }
            // VERIFY-COMPILE: Check Voice I/O flags and negotiated route on iPhone.
            // Enable on the stopped duplex engine before querying either format.
            try input.setVoiceProcessingEnabled(true)
            input.isVoiceProcessingBypassed = false
            input.isVoiceProcessingAGCEnabled = false // avoid gain pumping across the room
            // Leave other-audio ducking at the system default.
            guard input.isVoiceProcessingEnabled, !input.isVoiceProcessingBypassed,
                  !Self.hasHFP(session) else { throw RecorderError.noInput }
        }
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { throw RecorderError.noInput }
        sampleRate = format.sampleRate
        channels = processed ? 1 : format.channelCount
        if processed && (format.channelCount != 1 || format.commonFormat != .pcmFormatFloat32 || format.isInterleaved) {
            guard let mono = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
                  let conversion = AVAudioConverter(from: format, to: mono) else { throw RecorderError.noInput }
            conversion.downmix = true
            converter = conversion
        }
        segmentFrames = AVAudioFrameCount(Double(segmentMs) / 1000.0 * sampleRate)
        var output: MeetingRelay?
        if allowRelay {
            if processed || (format.commonFormat == .pcmFormatFloat32 && !format.isInterleaved),
               engine.outputNode.inputFormat(forBus: 0).channelCount > 0 {
                let link = MeetingRelay(captureMode: captureMode)
                engine.attach(link.player)
                engine.connect(link.player, to: engine.mainMixerNode, format: MeetingRelay.format)
                output = link
            } else {
                if processed { throw RecorderError.noInput }
                disableRelayLocked()
            }
        }
        generation += 1
        let graph = generation
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, time in
            self?.handleBuffer(buffer, time: time, graph: graph)
        }
        engine.prepare()
        do { try engine.start() } catch {
            input.removeTap(onBus: 0)
            throw error
        }
        relay = output
        self.engine = engine
        if processed, Self.hasHFP(session) { throw RecorderError.noInput }
        // The watchdog measures from HERE: an engine that starts and never
        // delivers a buffer is as dead as one that stopped.
        lastBufferAt = Date()
    }

    private func stopEngineLocked() {
        generation += 1
        relay?.invalidate()
        relay = nil
        if let engine = engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        engine = nil
        converter = nil
    }

    private func tearDownLocked() {
        stopEngineLocked()
        releaseInputLocked()
        stopWatchdogLocked()
        stopReacquireLocked()
        cancelPausedNoticeLocked(resumed: false)
        endBackgroundTask()
        removeObservers()
        AudioSessionController.shared.endCapture()
        captureId = nil
        journalURL = nil
    }

    /// Transfer the tap buffer to the recorder queue. Only a successful
    /// archive write may offer audio to the optional nonblocking relay.
    private func handleBuffer(_ tap: AVAudioPCMBuffer, time: AVAudioTime, graph: Int) {
        queue.async { [self] in
            guard graph == generation, state == .recording else { return }
            let buffer: AVAudioPCMBuffer
            do {
                if let converter {
                    // VERIFY-COMPILE: Same-rate PCM conversion must preserve tap frame count.
                    guard let mono = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: tap.frameLength)
                    else { throw RecorderError.noInput }
                    try converter.convert(to: mono, from: tap)
                    guard mono.frameLength == tap.frameLength else { throw RecorderError.noInput }
                    buffer = mono
                } else {
                    buffer = tap
                }
            } catch {
                handleInterruptionLocked(reason: "voice processing conversion failed")
                fallbackLocked(Self.describe(error))
                tryReacquireLocked(why: "raw conversion fallback")
                return
            }
            // The write holds its own reference to the file for the duration
            // of THIS scope only. Rotation happens after the scope ends: an
            // AVAudioFile finalizes its container when the LAST reference
            // goes away, and the first version rotated from inside the scope
            // that still held one — so "close then hash" hashed a file whose
            // trailer had not been written yet, every segment's checksum was
            // wrong, and every upload came back 409 (Regression; only
            // the final segment of a meeting, sealed by stop(), ever landed).
            var wrote = false
            do {
                guard let f = file else { return }
                try f.write(from: buffer)
                wrote = true
            } catch {
                lastError = NativeRecorder.describe(error)
                handleInterruptionLocked(reason: "write failed")
                if captureMode == .voiceProcessed { fallbackLocked("voice buffer write failed") }
                return
            }
            guard wrote else { return }
            if let relay, let captureId {
                relay.offer(buffer, time: time, capture: captureId)
                let trace = "graph=\(graph) sample=\(time.sampleTime) host=\(time.hostTime) frames=\(buffer.frameLength)"
                os_log("%{public}@", type: .debug, trace)
            }
            buffers += 1
            lastBufferAt = Date()
            fileFrames += buffer.frameLength
            if buffers % 25 == 0 { delegate?.recorder(self, audioBuffers: buffers) }
            if fileFrames >= segmentFrames {
                sealSegmentLocked()
                do { try openSegmentLocked() } catch {
                    lastError = NativeRecorder.describe(error)
                    handleInterruptionLocked(reason: "segment open failed")
                }
            }
        }
    }

    // MARK: - Segments (queue-locked)

    private func openSegmentLocked() throws {
        guard let captureId = captureId else { throw RecorderError.noCapture }
        let url = NativeRecorder.captureDir(captureId).appendingPathComponent("\(seq).m4a")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: Int(channels),
            AVEncoderBitRateKey: 32_000 * Int(channels),
        ]
        // AVAudioFile converts the tap's PCM into AAC on write.
        file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        fileFrames = 0
        currentSeq = seq
        currentT0Ms = Int64(Date().timeIntervalSince1970 * 1000) - startedAtMs
        currentURL = url
        seq += 1
    }

    /// Close the running file and hand it to the uploader. An empty file
    /// (no frames) is dropped and its seq handed back, like the web engine.
    private func sealSegmentLocked() {
        guard let url = currentURL, let captureId = captureId else { return }
        let frames = fileFrames
        file = nil            // the last reference: closes + finalizes the container
        currentURL = nil
        if frames == 0 {
            try? FileManager.default.removeItem(at: url)
            if seq == currentSeq + 1 { seq = currentSeq }
            return
        }
        let bytes = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int64) ?? 0
        let sha = NativeRecorder.sha256Hex(url)
        let metaURL = url.deletingPathExtension().appendingPathExtension("json")
        let meta: [String: Any] = [
            "captureId": captureId, "seq": currentSeq, "t0Ms": currentT0Ms, "bytes": bytes,
            "mime": "audio/mp4", "sha256": sha ?? "", "uploadBase": uploadBase, "client": client,
            "attempts": 0, "nextAt": 0, "parked": false, "sealedAt": Date().timeIntervalSince1970,
        ]
        if let data = try? JSONSerialization.data(withJSONObject: meta) {
            try? data.write(to: metaURL, options: .atomic)
        }
        sealedCount += 1
        let seg = SealedSegment(captureId: captureId, seq: currentSeq, t0Ms: currentT0Ms, bytes: bytes,
                                mime: "audio/mp4", fileURL: url, metaURL: metaURL)
        delegate?.recorder(self, didSeal: seg)
        SegmentUploader.shared.enqueue(seg)
    }

    private func discardSegmentLocked() {
        guard let url = currentURL else { return }
        file = nil
        currentURL = nil
        try? FileManager.default.removeItem(at: url)
    }

    // MARK: - Interruptions and recovery (queue-locked)

    private func setStateLocked(_ next: State, reason: String?) {
        state = next
        self.reason = reason
        delegate?.recorder(self, didChange: next, reason: reason)
    }

    private func handleInterruptionLocked(reason: String) {
        guard state == .recording || state == .interrupted else { return }
        sealSegmentLocked()
        stopEngineLocked()
        let first = state != .interrupted
        mic.lost(at: Self.now())
        if first {
            interruptions += 1
            setStateLocked(.interrupted, reason: reason)
            journalLocked("INTERRUPTED: \(reason)\(lastError.map { " (\($0))" } ?? "")")
            // In the background an app that is not doing audio is suspended
            // within seconds. Ask for the time iOS will give (about 30 s) so
            // the attempts below run, and tell the user if it runs out.
            beginBackgroundTask()
            schedulePausedNoticeLocked()
        } else {
            journalLocked("still interrupted: \(reason)")
        }
        armReacquireLocked()
    }

    /// One timer, for `mic.nextAttemptAt`. While `.interrupted` it is always armed: the only way out of
    /// `.interrupted` is an attempt that works, or the user stopping or pausing.
    private func armReacquireLocked() {
        stopReacquireLocked()
        guard state == .interrupted, let due = mic.nextAttemptAt else { return }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + max(0, due - Self.now()))
        t.setEventHandler { [weak self] in self?.tryReacquireLocked() }
        t.resume()
        reacquire = t
    }

    private func stopReacquireLocked() {
        reacquire?.cancel()
        reacquire = nil
    }

    /// iOS said something that can mean the microphone is free: try now rather than at the next tick.
    private func signalLocked(_ signal: MicReacquire.Signal) {
        guard state == .interrupted else { return }
        if mic.signal(signal, at: Self.now()) { armReacquireLocked() }
    }

    /// Deactivate, so the attempt that follows negotiates the route from nothing. For a session that keeps
    /// coming back active with no input (2026-12-31). Nobody is told to resume: we are about to take it back.
    private func rebuildSessionLocked() {
        releaseInputLocked()
        do { try AVAudioSession.sharedInstance().setActive(false) }
        catch { journalLocked("could not deactivate the session to rebuild it: \(NativeRecorder.describe(error))") }
    }

    /// The scheduled attempt (timer), or one the caller wants now (`why`).
    private func tryReacquireLocked(why forced: String? = nil) {
        guard state == .interrupted else { stopReacquireLocked(); return }
        guard let attempt = mic.begin(at: Self.now(), inFront: appState == "active", forced: forced) else {
            armReacquireLocked()
            return
        }
        if attempt.resetSession { rebuildSessionLocked() }
        do {
            // The whole configuration, not just setActive: whoever took the
            // microphone may have changed the category too.
            try startSegmentLocked()
            stopReacquireLocked()
            let lost = mic.end(at: Self.now())
            lostMs += lost
            lastError = nil
            setStateLocked(.recording, reason: "mic re-acquired")
            journalLocked(MicReacquire.resumedLine(attempt, lostMs: lost))
            cancelPausedNoticeLocked(resumed: true, lostThisTimeMs: lost)
            endBackgroundTask()
        } catch {
            let desc = NativeRecorder.describe(error)
            var noInput = false
            if case RecorderError.noInput = error { noInput = true }
            // Every attempt and its outcome is a line (see MicReacquire).
            journalLocked(MicReacquire.failedLine(attempt, desc))
            lastError = desc
            stopEngineLocked()
            mic.failed(noInput: noInput, at: Self.now())
            // '!int' from the background once the interruption is over: iOS will not let a non-mixable session
            // interrupt others from here. Fall back to a mixable one and try again straight away.
            if (error as NSError).code == 560557684, appState == "background", !mixableFallback,
               attempt.why != MicReacquire.timer || attempt.number >= 3 {
                mixableFallback = true
                journalLocked("background re-activation refused ('!int'): retrying with a mixable session")
                tryReacquireLocked(why: "mixable fallback")
                return
            }
            armReacquireLocked()
        }
    }

    // MARK: - Staying alive + telling the user (2026-12-09)

    private func beginBackgroundTask() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.bgTask == .invalid else { return }
            self.bgTask = UIApplication.shared.beginBackgroundTask(withName: "parley-recorder-reacquire") { [weak self] in
                // iOS is about to suspend us with the microphone still gone.
                guard let self = self else { return }
                let id = self.bgTask
                self.bgTask = .invalid
                self.queue.async {
                    self.journalLocked("background time is running out — still interrupted")
                    self.postPausedNoticeLocked()
                }
                // Give the notification request a moment to be handed over.
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
                    if id != .invalid { UIApplication.shared.endBackgroundTask(id) }
                }
            }
        }
    }

    private func endBackgroundTask() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.bgTask != .invalid else { return }
            UIApplication.shared.endBackgroundTask(self.bgTask)
            self.bgTask = .invalid
        }
    }

    /// A recording that has been without the microphone for 15 s says so,
    /// out loud, on the lock screen — not an hour later in a transcript.
    /// The two-minute reminder is left with iOS, so it arrives even if the
    /// app has been suspended by then.
    private func schedulePausedNoticeLocked() {
        pausedNotice?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.postPausedNoticeLocked() }
        pausedNotice = work
        queue.asyncAfter(deadline: .now() + MicReacquire.noticeAfter, execute: work)
        let content = UNMutableNotificationContent()
        content.title = MicReacquire.reminder.title
        content.body = MicReacquire.reminder.body
        content.sound = .default
        if #available(iOS 15.0, *) { content.interruptionLevel = .timeSensitive }
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: MicReacquire.reminderAfter, repeats: false)
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: NativeRecorder.reminderNotificationId, content: content, trigger: trigger), withCompletionHandler: nil)
    }

    /// `again`: the app moved to the background with the in-front wording on screen; replace it.
    private func postPausedNoticeLocked(again: Bool = false) {
        guard state == .interrupted, again || !pausedNoticeShown else { return }
        pausedNoticeShown = true
        pausedNoticeForBackground = appState == "background"
        let notice = MicReacquire.notice(reason: reason, background: pausedNoticeForBackground)
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.body = notice.body
        content.sound = .default
        if #available(iOS 15.0, *) { content.interruptionLevel = .timeSensitive }
        let req = UNNotificationRequest(identifier: NativeRecorder.pausedNotificationId, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req) { err in
            if let err = err { NSLog("[Parley] recorder: could not post the paused notification: \(err.localizedDescription)") }
        }
        journalLocked("posted the 'Recording paused' notification (\(pausedNoticeForBackground ? "open Parley" : "resumes by itself"))")
    }

    private func cancelPausedNoticeLocked(resumed: Bool, lostThisTimeMs: Int64 = 0) {
        pausedNotice?.cancel()
        pausedNotice = nil
        let center = UNUserNotificationCenter.current()
        center.removePendingNotificationRequests(withIdentifiers: [NativeRecorder.reminderNotificationId])
        center.removeDeliveredNotifications(withIdentifiers: [NativeRecorder.reminderNotificationId])
        guard pausedNoticeShown else { return }
        pausedNoticeShown = false
        center.removeDeliveredNotifications(withIdentifiers: [NativeRecorder.pausedNotificationId])
        guard resumed else { return }
        let content = UNMutableNotificationContent()
        content.title = "Recording resumed"
        let secs = Int(lostThisTimeMs / 1000)
        content.body = secs >= 60 ? "\(secs / 60) min \(secs % 60) s were not recorded." : "\(secs) s were not recorded."
        if #available(iOS 15.0, *) { content.interruptionLevel = .passive }
        center.add(UNNotificationRequest(identifier: NativeRecorder.pausedNotificationId + ".resumed", content: content, trigger: nil), withCompletionHandler: nil)
    }

    // MARK: - Journal

    /// One line per transition: wall clock, offset into the recording, what
    /// happened, and the state of the things that decide whether iOS lets
    /// us record (category, options, route, foreground/background).
    private func journalLocked(_ message: String) {
        let now = Date()
        let rel = startedAtMs > 0 ? Int64(now.timeIntervalSince1970 * 1000) - startedAtMs : 0
        let session = AVAudioSession.sharedInstance()
        let ins = session.currentRoute.inputs.map { $0.portType.rawValue }.joined(separator: ",")
        let outs = session.currentRoute.outputs.map { $0.portType.rawValue }.joined(separator: ",")
        let line = "\(NativeRecorder.isoFormatter.string(from: now)) +\(rel)ms \(message) | cat=\(session.category.rawValue) mode=\(session.mode.rawValue) opts=\(session.categoryOptions.rawValue) in=\(ins.isEmpty ? "none" : ins) out=\(outs.isEmpty ? "none" : outs) app=\(appState)"
        NSLog("[Parley] recorder: \(line)")
        journalLines.append(line)
        if journalLines.count > 80 { journalLines.removeFirst(journalLines.count - 80) }
        if let url = journalURL, let data = (line + "\n").data(using: .utf8) {
            if let h = try? FileHandle(forWritingTo: url) {
                h.seekToEndOfFile(); h.write(data); try? h.close()
            } else {
                try? data.write(to: url, options: .atomic)
            }
        }
        delegate?.recorder(self, journal: line)
        if let id = captureId { SegmentUploader.shared.reportJournal(captureId: id, uploadBase: uploadBase, line: line) }
    }

    static var alertsDoNotInterrupt: Bool {
        if #available(iOS 14.5, *) { return AVAudioSession.sharedInstance().prefersNoInterruptionsFromSystemAlerts }
        return false
    }

    static let isoFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    /// "message [domain code 'four']" — the OSStatus four-character code is
    /// what distinguishes "not allowed from the background" from "no input".
    static func describe(_ error: Error) -> String {
        let ns = error as NSError
        let code = ns.code
        var four = ""
        let u = UInt32(truncatingIfNeeded: code)
        let bytes = [UInt8(u >> 24 & 0xff), UInt8(u >> 16 & 0xff), UInt8(u >> 8 & 0xff), UInt8(u & 0xff)]
        if bytes.allSatisfy({ $0 >= 0x20 && $0 < 0x7f }) { four = " '" + String(bytes: bytes, encoding: .ascii)! + "'" }
        return "\(ns.localizedDescription) [\(ns.domain) \(code)\(four)]"
    }

    /// No input buffer for 5 s while "recording" = the engine is dead in a
    /// way nothing reported. Route it through the interruption path.
    private func startWatchdogLocked() {
        stopWatchdogLocked()
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + 5.0, repeating: 5.0)
        t.setEventHandler { [weak self] in
            guard let self = self, self.state == .recording, let last = self.lastBufferAt else { return }
            if Date().timeIntervalSince(last) > 5.0 {
                self.handleInterruptionLocked(reason: "no audio buffers for 5 s")
                if self.captureMode == .voiceProcessed { self.fallbackLocked("no voice buffers") }
            }
        }
        t.resume()
        watchdog = t
    }

    private func stopWatchdogLocked() {
        watchdog?.cancel()
        watchdog = nil
    }

    private func installObservers() {
        guard !observersInstalled else { return }
        observersInstalled = true
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(onSessionInterruption(_:)),
                       name: AVAudioSession.interruptionNotification, object: nil)
        nc.addObserver(self, selector: #selector(onEngineConfigurationChange(_:)),
                       name: .AVAudioEngineConfigurationChange, object: nil)
        nc.addObserver(self, selector: #selector(onMediaServicesReset(_:)),
                       name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        nc.addObserver(self, selector: #selector(onRouteChange(_:)),
                       name: AVAudioSession.routeChangeNotification, object: nil)
        nc.addObserver(self, selector: #selector(onAppState(_:)), name: UIApplication.didBecomeActiveNotification, object: nil)
        nc.addObserver(self, selector: #selector(onAppState(_:)), name: UIApplication.willResignActiveNotification, object: nil)
        nc.addObserver(self, selector: #selector(onAppState(_:)), name: UIApplication.didEnterBackgroundNotification, object: nil)
        nc.addObserver(self, selector: #selector(onAppState(_:)), name: UIApplication.willEnterForegroundNotification, object: nil)
    }

    private func removeObservers() {
        guard observersInstalled else { return }
        observersInstalled = false
        NotificationCenter.default.removeObserver(self)
    }

    @objc private func onSessionInterruption(_ notif: Notification) {
        guard let info = notif.userInfo,
              let typeRaw = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
        let why = (info[AVAudioSessionInterruptionReasonKey] as? UInt).map { " reason=\($0)" } ?? ""
        let optsRaw = (info[AVAudioSessionInterruptionOptionKey] as? UInt) ?? 0
        let shouldResume = AVAudioSession.InterruptionOptions(rawValue: optsRaw).contains(.shouldResume)
        queue.async { [self] in
            switch type {
            case .began:
                handleInterruptionLocked(reason: "iOS audio interruption\(why)")
            case .ended:
                journalLocked("iOS audio interruption ended (shouldResume=\(shouldResume))")
                // Resume whether or not iOS suggests it: this is a recorder.
                signalLocked(.interruptionEnded)
            @unknown default:
                break
            }
        }
    }

    @objc private func onEngineConfigurationChange(_ notif: Notification) {
        guard let changed = notif.object as? AVAudioEngine, changed === engine else { return }
        queue.async { [self, weak changed] in
            guard state == .recording, let changed, changed === engine else { return }
            handleInterruptionLocked(reason: "audio route/format changed")
            tryReacquireLocked(why: "route change")
        }
    }

    /// The session's own account of a route change. The engine notification
    /// above does the restarting; this one is the evidence (who, why), and
    /// it catches the one change the engine may not report: somebody else
    /// in this process — WKWebView, when the page plays a sound — replacing
    /// the record category.
    @objc private func onRouteChange(_ notif: Notification) {
        let raw = (notif.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
        queue.async { [self] in
            guard state == .recording || state == .interrupted else { return }
            if state == .recording, captureMode == .voiceProcessed, Self.hasHFP(AVAudioSession.sharedInstance()) {
                handleInterruptionLocked(reason: "Bluetooth HFP route")
                fallbackLocked("Bluetooth HFP route")
                tryReacquireLocked(why: "restore meeting microphone")
                return
            }
            let category = AVAudioSession.sharedInstance().category
            let recordCapable = category == .playAndRecord || category == .record
            // Our own setCategory echoes back as categoryChange on every
            // retry: only worth a line when the category is no longer ours.
            if raw != AVAudioSession.RouteChangeReason.categoryChange.rawValue || !recordCapable {
                relay?.invalidate()
                journalLocked("route change reason=\(NativeRecorder.routeReason(raw))")
            }
            if state == .recording, !recordCapable {
                handleInterruptionLocked(reason: "the audio session category was changed to \(category.rawValue)")
                tryReacquireLocked(why: "category taken")
            } else if state == .interrupted {
                // The microphone coming back is a route change too, and iOS does not always say
                // "interruption ended" (2026-12-31: it never did).
                signalLocked(.routeChange)
            }
        }
    }

    @objc private func onAppState(_ notif: Notification) {
        let name: String
        switch notif.name {
        case UIApplication.didBecomeActiveNotification: name = "active"
        case UIApplication.willResignActiveNotification: name = "inactive"
        case UIApplication.didEnterBackgroundNotification: name = "background"
        case UIApplication.willEnterForegroundNotification: name = "foreground"
        default: name = "unknown"
        }
        queue.async { [self] in
            guard state != .stopped else { return }
            appState = name
            journalLocked("app \(name)")
            // Coming back to the front is the one moment iOS always allows
            // the microphone: do not wait for the next 3 s tick.
            if name == "active" { signalLocked(.appActive) }
            if name == "foreground" { signalLocked(.appForeground) }
            // "Resumes by itself" stops being true once the app can be suspended: say "open Parley" instead.
            if name == "background", state == .interrupted, pausedNoticeShown, !pausedNoticeForBackground { postPausedNoticeLocked(again: true) }
        }
    }

    @objc private func onMediaServicesReset(_ notif: Notification) {
        queue.async { [self] in
            guard state == .recording || state == .interrupted else { return }
            handleInterruptionLocked(reason: "media services were reset")
        }
    }

    static func routeReason(_ raw: UInt) -> String {
        switch AVAudioSession.RouteChangeReason(rawValue: raw) {
        case .newDeviceAvailable?: return "newDeviceAvailable"
        case .oldDeviceUnavailable?: return "oldDeviceUnavailable"
        case .categoryChange?: return "categoryChange"
        case .override?: return "override"
        case .wakeFromSleep?: return "wakeFromSleep"
        case .noSuitableRouteForCategory?: return "noSuitableRouteForCategory"
        case .routeConfigurationChange?: return "routeConfigurationChange"
        default: return "unknown(\(raw))"
        }
    }

    // MARK: - Helpers

    static func sha256Hex(_ url: URL) -> String? {
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return nil }
        return SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    enum RecorderError: LocalizedError {
        case busy, noInput, noCapture
        case notRecordCategory(String)
        var errorDescription: String? {
            switch self {
            case .busy: return "a recording is already running"
            case .noInput: return "no audio input available"
            case .noCapture: return "no capture in progress"
            case .notRecordCategory(let c): return "the audio session is not a recording session (\(c))"
            }
        }
    }
}
