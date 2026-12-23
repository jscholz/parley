import AVFoundation
import SwiftUI
import UIKit
import UserNotifications

/// Recording a meeting. The microphone and the audio files are `NativeRecorder`'s job and getting the files to the
/// server is `SegmentUploader`'s (both shared with the Capacitor app); this class is the part that used to be
/// JavaScript: it names the meeting, starts recording at once without waiting for the network, and tells the
/// server about it (create → activate → … → stop once every file has arrived) whenever the server can be reached.
@MainActor @Observable
final class MeetingRecorder: NativeRecorderDelegate, SegmentUploaderDelegate {
    static let shared = MeetingRecorder()

    enum Phase: Equatable {
        case idle
        case starting
        case recording, paused
        /// The microphone was taken away (a call, another app); the recorder is trying to get it back.
        case interrupted
        /// Stopped; audio is still being sent.
        case finishing
    }

    private(set) var phase: Phase = .idle
    private(set) var captureID: String?
    private(set) var title = ""
    private(set) var chatID: String?
    private(set) var startedAt: Date?
    // Only the displayed timer freezes. Segment, mark and image offsets keep
    // using startedAt, including time the microphone was unavailable.
    private var frozenAt: Date?
    private var gaps: TimeInterval = 0

    func elapsed(at now: Date) -> TimeInterval {
        guard let startedAt else { return 0 }
        return max(0, (frozenAt ?? now).timeIntervalSince(startedAt) - gaps)
    }

    /// Audio files of any meeting still on this phone.
    private(set) var pendingUploads = 0
    private(set) var offline = false
    private(set) var error: String?

    let agent = MeetingAgent()
    let camera = LiveCamera(meeting: true)
    private var frames = MeetingFrames()
    private var drain: Task<Void, Never>?
    private(set) var changingPause = false
    private(set) var flagStatus: String?
    private var latestFlag: Int64?
    var locked = false

    private var api: ParleyAPI?
    // VERIFY-COMPILE: a relaunch retries refused commands from the intact ledger.
    private var blocked = Set<String>()
    private var ledger: [LedgerEntry]
    private var syncing = false
    private var loop: Task<Void, Never>?
    private var lastHealth = Date.distantPast
    /// When an audio file last reached the server (or recording began).
    private var lastUploadAt = Date()
    /// The "recording is safe, waiting for a connection" notice is showing.
    private var backlogNoticeShown = false
    private static let backlogNoticeID = "parley.meeting.backlog"
    private static let ledgerURL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("parley-meetings/ledger.json")

    var isRecording: Bool { phase == .recording || phase == .paused || phase == .interrupted || phase == .starting }
    /// A meeting is being recorded or its audio is still leaving the phone.
    var isBusy: Bool { phase != .idle }

    private init() {
        ledger = MeetingLedger.load(from: Self.ledgerURL)
    }

    /// Called once the server is known: sends whatever an earlier run of the app left behind.
    func attach(api: ParleyAPI) {
        self.api = api
        NativeRecorder.shared.delegate = self
        SegmentUploader.shared.delegate = self
        SegmentUploader.shared.kick()
        refreshPending()
        // A meeting that was being recorded when the app was closed is over: finish it on the server.
        if !NativeRecorder.shared.isRunning {
            var changed = false
            for i in ledger.indices where !ledger[i].stopRequested { ledger[i].stopRequested = true; changed = true }
            if changed { save() }
        }
        startLoop()
    }

    // MARK: Start and stop

    /// `linkedChat`: the chat the transcript is filed in; nil gives the meeting a chat of its own. `newChat`: that
    /// chat does not exist on the server yet (a fresh, unsent chat), so the server creates it.
    func start(title: String? = nil, linkedChat: String? = nil, newChat: Bool = false, styles: [CallStyle], landing: Bool = false) async {
        guard phase == .idle, let api else { return }
        error = nil
        let video = UserDefaults.standard.bool(forKey: "parley.videoMeeting")
        if let reason = AudioOwner.shared.request(.meeting, by: self) { error = reason; return }
        MeetingAudio.shared.stop()
        phase = .starting
        guard await AVAudioApplication.requestRecordPermission() else {
            AudioOwner.shared.release(self)
            phase = .idle
            error = "Microphone access is off. Turn it on in Settings › Parley."
            return
        }
        let now = Date()
        let entry = LedgerEntry(id: MeetingLedger.mintCaptureID(now: now),
                                title: title?.trimmingCharacters(in: .whitespaces).nilIfEmpty ?? MeetingLedger.defaultTitle(now: now),
                                linkedChat: linkedChat ?? MeetingLedger.mintChatID(), mintedSession: linkedChat == nil || newChat,
                                createdAt: now.timeIntervalSince1970 * 1000)
        let voice = MeetingVoicePolicy.available(in: styles)
        agent.prepare(entry, api: api, enabled: voice, landing: landing)
        let included = agent.invited
        ledger.append(entry)
        save()
        let base = api.base.absoluteString.hasSuffix("/") ? String(api.base.absoluteString.dropLast()) : api.base.absoluteString
        do {
            // Off the main thread: starting the audio engine can take a moment.
            try await Task.detached(priority: .userInitiated) {
                // VERIFY-COMPILE: retain the existing file rotation and uploader, now every five seconds.
                try NativeRecorder.shared.start(captureId: entry.id, segmentMs: 5_000, startedAtMs: Int64(entry.createdAt),
                                                uploadBase: base, client: "native-recorder", meetingVoice: voice, agentIncluded: included)
            }.value
        } catch {
            agent.end()
            ledger.removeAll { $0.id == entry.id }
            save()
            AudioOwner.shared.release(self)
            phase = .idle
            self.error = "Couldn't start recording: \(NativeRecorder.describe(error))"
            return
        }
        captureID = entry.id
        self.title = entry.title
        chatID = entry.linkedChat
        startedAt = now
        frozenAt = nil
        gaps = 0
        lastUploadAt = now
        phase = .recording
        camera.snapshot = { [weak self] jpeg, date in self?.enqueue(jpeg, taken: date) }
        camera.report = { [weak self] message in
            guard let self else { return }
            if !self.camera.busy {
                self.camera.wanted = false
                self.suspendCamera()
            }
            self.error = message
        }
        camera.wanted = video
        if video { camera.start() }
        UIApplication.shared.isIdleTimerDisabled = true
        Haptics.success()
        startLoop()
    }

    func toggleCamera() {
        guard phase == .recording else { return }
        if camera.busy {
            camera.wanted = false
            suspendCamera()
        } else {
            error = nil
            camera.toggle()
        }
    }

    private func suspendCamera() {
        agent.cameraOff()
        camera.stop()
        drain?.cancel()
        drain = nil
        frames = MeetingFrames()
    }

    private func endVideo() {
        agent.end()
        suspendCamera()
        camera.snapshot = nil
        camera.wanted = false
        locked = false
        flagStatus = nil
        latestFlag = nil
    }

    private func enqueue(_ jpeg: Data, taken: Date) {
        guard phase == .recording, let api, let id = captureID, let startedAt else { return }
        agent.image(jpeg, at: taken)
        frames.append(jpeg, milliseconds: MeetingClock.milliseconds(since: startedAt, at: taken))
        guard drain == nil, ledger.contains(where: { $0.id == id && $0.registered }) else { return }
        drain = Task {
            while !Task.isCancelled, let frame = frames.first {
                let status = await api.uploadMeetingFrame(frame, capture: id)
                guard !Task.isCancelled else { return }
                if !frames.complete(status: status) { break }
            }
            if !Task.isCancelled { drain = nil }
        }
    }

    func togglePause() async {
        guard !changingPause, phase == .recording || phase == .paused else { return }
        changingPause = true
        defer { changingPause = false }
        let resume = phase == .paused
        if !resume { agent.remove(); suspendCamera() } else { error = nil }
        do {
            try await Task.detached(priority: .userInitiated) {
                if resume { try NativeRecorder.shared.resume() }
                else { NativeRecorder.shared.pause() }
            }.value
        } catch {
            self.error = "Couldn’t resume recording: " + NativeRecorder.describe(error)
        }
    }

    func flag() async {
        guard phase == .recording, let id = captureID, let startedAt,
              let i = ledger.firstIndex(where: { $0.id == id }) else { return }
        let time = MeetingClock.milliseconds(since: startedAt, at: Date())
        latestFlag = time
        flagStatus = "Saving flag…"
        ledger[i].marks = (ledger[i].marks ?? []) + [time]
        save()
        await syncOnce()
    }

    /// Stop recording. The last audio file is sealed here; the server is told the meeting is over once all of the
    /// audio has reached it, which may be later (or the next time the app runs).
    func stop() async {
        guard isRecording, let id = captureID else { return }
        phase = .finishing
        endVideo()
        UIApplication.shared.isIdleTimerDisabled = false
        await pingHealth(force: true)
        _ = await Task.detached(priority: .userInitiated) { NativeRecorder.shared.stop() }.value
        AudioOwner.shared.release(self)
        SegmentUploader.shared.kick()
        if let i = ledger.firstIndex(where: { $0.id == id }) { ledger[i].stopRequested = true; save() }
        refreshPending()
        startLoop()
    }

    /// Throw the recording away: the server moves what it has to Recently deleted.
    func discard() async {
        guard isRecording, let id = captureID, let api else { return }
        phase = .finishing
        endVideo()
        await Task.detached { NativeRecorder.shared.cancel() }.value
        AudioOwner.shared.release(self)
        UIApplication.shared.isIdleTimerDisabled = false
        let wasRegistered = ledger.first { $0.id == id }?.registered ?? false
        ledger.removeAll { $0.id == id }
        save()
        // The audio already on the phone goes too, or it would be retried against a meeting that no longer exists.
        try? FileManager.default.removeItem(at: NativeRecorder.captureDir(id))
        if wasRegistered { _ = await api.captureDiscard(id) }
        clearCurrent()
    }

    private func clearCurrent() {
        phase = .idle
        captureID = nil
        title = ""
        chatID = nil
        startedAt = nil
    }

    // MARK: Telling the server

    private func startLoop() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while let self, !Task.isCancelled {
                await self.syncOnce()
                if self.ledger.isEmpty && self.phase == .idle && self.pendingUploads == 0 { break }
                try? await Task.sleep(for: .seconds(self.offline ? 6 : 3))
            }
            self?.loop = nil
        }
    }

    /// One pass over every meeting this phone still owes the server something for.
    private func syncOnce() async {
        guard let api, !syncing else { return }
        syncing = true
        defer { syncing = false }
        pendingUploads = await Self.pendingCount(nil)
        for entry in ledger {
            if blocked.contains(entry.id) {
                if entry.id == captureID && entry.stopRequested { clearCurrent() }
                continue
            }
            let recording = entry.id == captureID && isRecording
            let pending = await Self.pendingCount(entry.id)
            let step = MeetingLedger.nextStep(entry, recording: recording, pendingSegments: pending)
            guard step != .wait else { continue }
            let status = await api.captureStep(step, entry: entry)
            offline = status == 0
            guard let i = ledger.firstIndex(where: { $0.id == entry.id }) else { continue }
            switch (step, MeetingLedger.outcome(of: step, status: status)) {
            case (.register, .advance): ledger[i].registered = true; SegmentUploader.shared.kick()
            case (_, .terminal(let reason)):
                blocked.insert(entry.id)
                error = "Meeting sync paused (\(reason)). Reopen Parley to retry. Local files are kept."
                if entry.id == captureID && ledger[i].stopRequested { clearCurrent() }
            case (.mark(let time), .advance):
                ledger[i].marks?.removeAll { $0 == time }
                if entry.id == captureID && latestFlag == time {
                    flagStatus = "Flag saved"
                    Task { @MainActor in
                        try? await Task.sleep(for: .seconds(3))
                        if self.captureID == entry.id && self.latestFlag == time { self.flagStatus = nil }
                    }
                }
            case (.activate, .advance):
                ledger[i].activated = true
                agent.activate(entry.id)
            case (.stop, .advance):
                ledger.remove(at: i)
                if entry.id == captureID {
                    clearCurrent()
                    Haptics.success()
                }
            default: break
            }
            save()
        }
        if isRecording { await pingHealth(force: false) }
        updateBacklogNotice()
    }

    /// The server warns when it stops hearing from the phone, but it cannot tell an offline phone from a stopped
    /// one. The phone can: while it is recording and its audio is piling up unsent, it says so itself, once, and
    /// withdraws the notice when it has caught up (2026-12-14: a meeting recorded fine for an hour with no route
    /// to the server, and the only message was the server's "may not be recording").
    private func updateBacklogNotice(now: Date = Date()) {
        let center = UNUserNotificationCenter.current()
        let waiting = pendingUploads
        if backlogNoticeShown && (waiting <= 1 || !isBusy) {
            backlogNoticeShown = false
            center.removeDeliveredNotifications(withIdentifiers: [Self.backlogNoticeID])
            return
        }
        guard !backlogNoticeShown, isRecording, waiting >= 3, now.timeIntervalSince(lastUploadAt) >= 4 * 60 else { return }
        backlogNoticeShown = true
        let content = UNMutableNotificationContent()
        content.title = "Recording is safe on your phone"
        // VERIFY-COMPILE: estimate backlog at the current recorder cadence.
        let minutes = max(1, waiting * 5 / 60)
        content.body = "Parley's server can't be reached. About \(minutes) min of audio is waiting and will upload when the connection is back. Keep recording."
        content.threadIdentifier = "parley.meeting"
        center.add(UNNotificationRequest(identifier: Self.backlogNoticeID, content: content, trigger: nil))
    }

    /// What the recorder looks like right now, every 30 s: the server keeps it with the meeting, and it is the
    /// evidence when a recording goes wrong.
    private func pingHealth(force: Bool) async {
        guard let api, let id = captureID, ledger.first(where: { $0.id == id })?.registered == true else { return }
        guard force || Date().timeIntervalSince(lastHealth) >= 30 else { return }
        lastHealth = Date()
        let s = await Task.detached { NativeRecorder.shared.status() }.value
        let upload = await Task.detached { SegmentUploader.shared.diagnostics() }.value
        var snapshot: [String: Any] = [
            "phase": String(describing: phase), "engine": "native", "recorder_state": s.state.rawValue,
            "chunks": s.buffers, "sealed_segments": s.sealed, "pending_uploads": pendingUploads,
            "capture_mode": s.captureMode.rawValue, "session_category": s.sessionCategory, "input_route": s.route, "interruptions": s.interruptions,
            "lost_ms": s.lostMs, "reacquire_attempts": s.reacquireAttempts, "recorder_app_state": s.appState,
            "app_state": UIApplication.shared.applicationState == .active ? "active" : UIApplication.shared.applicationState == .inactive ? "inactive" : "background",
            "journal": s.journal, "upload": upload,
            "build": "native " + (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"),
        ]
        if let v = s.lastBufferAgeMs { snapshot["lastBufferAgeMs"] = v }
        if let v = s.interruptedForMs { snapshot["interrupted_for_ms"] = v }
        if let v = s.lastError { snapshot["last_error"] = v }
        if let v = s.reason { snapshot["reason"] = v }
        guard JSONSerialization.isValidJSONObject(snapshot) else { return }
        await api.captureHealth(id, snapshot: snapshot)
    }

    /// The uploader is only ever asked from off the main thread: its queue reads the app's state ON the main
    /// thread, so waiting for it here would deadlock (it hung the app at launch on 2026-12-14).
    private func refreshPending() {
        Task { pendingUploads = await Self.pendingCount(nil) }
    }

    private nonisolated static func pendingCount(_ captureID: String?) async -> Int {
        await Task.detached { SegmentUploader.shared.pending(captureId: captureID).count }.value
    }

    private func save() { MeetingLedger.save(ledger, to: Self.ledgerURL) }

    // MARK: Recorder and uploader callbacks (any thread)

    nonisolated func recorder(_ r: NativeRecorder, didChange state: NativeRecorder.State, reason: String?) {
        Task { @MainActor in
            guard self.captureID != nil, self.isRecording else { return }
            switch state {
            case .recording:
                if let frozen = self.frozenAt { self.gaps += Date().timeIntervalSince(frozen) }
                self.frozenAt = nil
                self.phase = .recording
                if self.camera.wanted && !self.camera.busy { self.camera.start(front: self.camera.front) }
            case .interrupted, .paused:
                if self.frozenAt == nil { self.frozenAt = Date() }
                self.phase = state == .paused ? .paused : .interrupted
                self.suspendCamera()
            case .stopped: break
            }
        }
    }

    nonisolated func recorder(_ r: NativeRecorder, didSeal segment: NativeRecorder.SealedSegment) {
        Task { @MainActor in self.refreshPending() }
    }

    nonisolated func recorder(_ r: NativeRecorder, audioBuffers count: Int) {}
    nonisolated func recorder(_ r: NativeRecorder, journal line: String) {}

    nonisolated func uploader(_ u: SegmentUploader, didUpload captureId: String, seq: Int) {
        Task { @MainActor in
            self.lastUploadAt = Date()
            self.refreshPending()
        }
    }

    nonisolated func uploader(_ u: SegmentUploader, didFail captureId: String, seq: Int, status: Int, parked: Bool, error: String?) {
        Task { @MainActor in
            self.refreshPending()
            if parked {
                self.blocked.insert(captureId)
                self.error = "Audio kept on this phone (HTTP \(status)). Reopen Parley to retry."
            }
        }
    }

    nonisolated func uploader(_ u: SegmentUploader, networkOnline online: Bool) {
        Task { @MainActor in self.offline = !online }
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
