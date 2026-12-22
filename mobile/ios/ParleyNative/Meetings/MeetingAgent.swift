import AVFoundation
import Observation

/// An invitation lasts at most one recording. Each fresh recorder graph
/// gets a fresh socket, with no replay of either input or spoken replies.
@MainActor @Observable
final class MeetingAgent {
    private(set) var invited = false
    private(set) var muted = false
    private(set) var audible = false
    private(set) var connected = false
    private(set) var failure: String?
    private(set) var available = false
    var speaking: Bool { playing > 0 && !muted }
    private var playing = 0
    private var sentSamples = 0
    private var micEnd = 0.0
    private var playedMs = 0
    private var reportPlayback = false
    private var generation = -1
    private var capture: String?
    private var chat = ""
    private var api: ParleyAPI?
    private var relay: MeetingRelay?
    private var activated = false
    private var socket: URLSessionWebSocketTask?
    private var token = UUID()
    private var replies = MeetingReplies()
    private var profileObserver: Task<Void, Never>?
    private var preparing: Task<Void, Never>?
    private var watchdog: Task<Void, Never>?
    private var pending = 0
    private var queuedPlayback = 0
    private var stalledSince: Double?
    private var imagePending = false
    private var cameraOn = false
    private var lastImage = Date.distantPast

    func prepare(_ entry: LedgerEntry, api: ParleyAPI, enabled: Bool, landing: Bool) {
        end()
        guard enabled else { return }
        self.api = api
        capture = entry.id
        chat = entry.linkedChat
        available = true
        invited = MeetingVoicePolicy.autoInvite(landing: landing)
    }

    func end() {
        remove()
        capture = nil
        relay = nil
        activated = false
        available = false
        api = nil
    }

    func activate(_ id: String) {
        guard capture == id else { return }
        activated = true
        connect()
    }

    func ready(_ link: MeetingRelay, capture id: String, audible: Bool) {
        guard capture == id, available else { return }
        if relay !== link { disconnect() }
        relay = link
        self.audible = audible
        connect()
    }

    func lost(_ link: MeetingRelay) {
        guard relay === link else { return }
        disconnect()
        relay = nil
    }

    func unavailable(_ id: String?) {
        guard let id, capture == id else { return }
        let wasInvited = invited
        end()
        if wasInvited { failure = MeetingVoiceFailure.relay.message }
    }

    func invite() {
        guard available else { return }
        failure = nil
        invited = true
        connect()
    }

    func remove() {
        invited = false
        disconnect()
        muted = false
        failure = nil
    }

    private(set) var speakMode = "addressed"

    func setSpeakMode(_ mode: String) {
        guard let api, mode != speakMode else { return }
        let previous = speakMode
        speakMode = mode
        control(["type": "agent-profile", "meetingAgentSpeak": mode])
        Task {
            do { try await api.setPref("meetingAgentSpeak", mode) }
            catch {
                guard speakMode == mode else { return }
                speakMode = previous
                if connected { control(["type": "agent-profile", "meetingAgentSpeak": previous]) }
            }
        }
    }

    func toggleMute() {
        muted.toggle()
        interrupt()
        if connected { control(["type": "meeting-mute", "muted": muted || !audible]) }
    }

    // VERIFY-COMPILE: Check final playback reports on device during mute and reply changes.
    private func reportPosition(at end: Double, queuedMs: Int) {
        let sample = sentSamples + Int(((end - micEnd) * 24000).rounded())
        control(["type": "live-playback", "reply_id": replies.latest, "played_ms": playedMs,
                 "at_sample": max(0, sample), "queued_ms": queuedMs])
    }

    private func flushReport() {
        if reportPlayback && playing > 0 && sentSamples > 0 {
            reportPosition(at: AVAudioTime.seconds(forHostTime: mach_absolute_time()), queuedMs: 0)
        }
    }

    private func interrupt() {
        flushReport()
        replies.interrupt()
        playing = 0
        if let relay { NativeRecorder.shared.withRelay(relay) { $0.flush() } }
    }

    private func disconnect() {
        token = UUID()
        profileObserver?.cancel()
        profileObserver = nil
        preparing?.cancel()
        preparing = nil
        watchdog?.cancel()
        watchdog = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        connected = false
        pending = 0
        queuedPlayback = 0
        stalledSince = nil
        imagePending = false
        cameraOn = false
        sentSamples = 0
        replies = MeetingReplies()
        generation = -1
        playing = 0
        if let relay { NativeRecorder.shared.withRelay(relay) { $0.listen(nil) } }
    }

    private func fail(_ id: UUID, _ reason: MeetingVoiceFailure = .socket) {
        guard token == id else { return }
        remove()
        failure = reason.message
    }

    private func connect() {
        guard invited, activated, socket == nil, relay != nil, let api, let capture else { return }
        let id = token
        guard preparing == nil else { return }
        guard let resource = api.absolute("/api/parley/captures/\(capture)/transcript") else { return fail(id, .invalidReply) }
        // VERIFY-COMPILE: Verify cookie storage and task cancellation across recorder replacements.
        preparing = Task {
            let prefs = try? await api.prefs()
            var access = URLRequest(url: resource, cachePolicy: .reloadIgnoringLocalCacheData)
            access.setValue("invite", forHTTPHeaderField: "X-Parley-Meeting")
            guard let (_, response) = try? await api.session.data(for: access) else { return fail(id) }
            guard (response as? HTTPURLResponse)?.statusCode == 204 else { return fail(id, .refused) }
            guard token == id, !Task.isCancelled else { return }
            preparing = nil
            open(api, capture: capture, id: id, prefs: prefs ?? [:])
        }
    }

    private func open(_ api: ParleyAPI, capture: String, id: UUID, prefs: [String: Any]) {
        guard let endpoint = api.absolute("/api/rtc/meeting"),
              var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else { return fail(id) }
        parts.scheme = parts.scheme == "https" ? "wss" : "ws"
        guard let url = parts.url else { return fail(id) }
        // VERIFY-COMPILE: Check URLSession websocket callback overloads and MainActor hops in Xcode.
        var request = URLRequest(url: url)
        if let cookies = api.session.configuration.httpCookieStorage?.cookies(for: endpoint) {
            request.allHTTPHeaderFields = HTTPCookie.requestHeaderFields(with: cookies)
        }
        let ws = api.session.webSocketTask(with: request)
        socket = ws
        ws.maximumMessageSize = 65536
        ws.resume()
        speakMode = prefs["meetingAgentSpeak"] as? String ?? "addressed"
        var start = LiveAgentProfile.fields(prefs)
        start.merge(["type": "start", "mode": "live", "meeting": agentName(prefs["agentName"] as? String), "capture_id": capture,
                     "chat_id": chat, "liveCallSave": "off", "muted": muted || !audible]) { _, new in new }
        // VERIFY-COMPILE: use the same wall clock as frames, including on rejoin.
        if let origin = MeetingRecorder.shared.startedAt {
            start["recorder_ms"] = MeetingClock.milliseconds(since: origin, at: Date())
        }
        control(start)
        watchdog = Task {
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                guard token == id, connected else { return fail(id, .timeout) }
                if Date().timeIntervalSince(lastPong) > 30 { return fail(id, .timeout) }
                ws.sendPing { error in
                    Task { @MainActor in
                        guard self.token == id else { return }
                        if error != nil { self.fail(id) } else { self.lastPong = Date() }
                    }
                }
            }
        }
        Task {
            do {
                while token == id {
                    let message = try await ws.receive()
                    guard token == id else { return }
                    receive(message, id: id)
                }
            } catch { fail(id) }
        }
    }

    private var lastPong = Date.distantPast

    private func receive(_ message: URLSessionWebSocketTask.Message, id: UUID) {
        guard let relay else { return }
        switch message {
        case .data(let packet):
            guard connected, audible, !muted, replies.accepts(packet) else { return }
            let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
            guard queuedPlayback < 12 else { return }
            queuedPlayback += 1
            NativeRecorder.shared.withRelay(relay) { link in
                link.play(packet, token: id, received: now)
                Task { @MainActor in
                    if self.token == id { self.queuedPlayback -= 1 }
                }
            }
        case .string(let json):
            guard let event = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any],
                  let type = event["type"] as? String else { return fail(id, .invalidReply) }
            switch type {
            case "ready":
                guard event["speak_control"] as? Bool == true else { return fail(id, .speakControl) }
                lastPong = Date()
                connected = true
                control(["type": "meeting-mute", "muted": muted || !audible])
                profileObserver = LiveAgentProfile.observe { [weak self] fields in
                    if let mode = fields["meetingAgentSpeak"] as? String { self?.speakMode = mode }
                    self?.control(fields)
                }
                NativeRecorder.shared.withRelay(relay) { $0.listen(id) }
            case "live-reply":
                if let number = event["reply_id"] as? UInt32, number > replies.latest {
                    flushReport()
                    _ = replies.begin(number)
                    reportPlayback = event["playback_ack"] as? Bool == true
                    playedMs = 0
                    playing = 0
                    NativeRecorder.shared.withRelay(relay) { $0.flush() }
                    if muted || !audible { replies.interrupt() }
                }
            case "live-interrupted": interrupt()
            case "live-state":
                if let state = event["state"] as? String {
                    if state == "reconnecting" { interrupt() }
                    if state == "ready" { sentSamples = 0 }
                    if state == "ended" || state == "failed" { fail(id, .server) }
                }
            case "error": fail(id, .serverError(code: event["code"] as? String))
            default: break
            }
        @unknown default: fail(id)
        }
    }

    private func control(_ object: [String: Any]) {
        guard let socket, let data = try? JSONSerialization.data(withJSONObject: object) else { return }
        let id = token
        socket.send(.string(String(decoding: data, as: UTF8.self))) { error in
            if error != nil { Task { @MainActor in self.fail(id) } }
        }
    }

    func send(_ packets: [Data], token id: UUID, end: Double) {
        guard !packets.isEmpty, token == id, connected, let socket,
              AVAudioTime.seconds(forHostTime: mach_absolute_time()) - end < 0.25 else { return }
        if pending >= 12 {
            if let stalledSince, end - stalledSince > 1 { fail(id) }
            else if stalledSince == nil { stalledSince = end }
            return
        }
        stalledSince = nil
        let sending = packets.prefix(12 - pending)
        micEnd = end - Double(packets.count - sending.count) * 0.020
        sentSamples += sending.count * 480
        for packet in sending {
            pending += 1
            socket.send(.data(packet)) { error in
                Task { @MainActor in
                    guard self.token == id else { return }
                    self.pending -= 1
                    if error != nil { self.fail(id) }
                }
            }
        }
    }

    func image(_ jpeg: Data, at date: Date) {
        guard connected, let socket, !imagePending, jpeg.count <= 262144,
              date.timeIntervalSince(lastImage) >= 1 else { return }
        lastImage = date
        imagePending = true
        cameraOn = true
        let id = token
        socket.send(.string("{\"type\":\"camera-frame\",\"jpeg\":\"\(jpeg.base64EncodedString())\"}")) { error in
            Task { @MainActor in
                guard self.token == id else { return }
                self.imagePending = false
                if error != nil { self.fail(id) }
            }
        }
    }

    func cameraOff() {
        if cameraOn { control(["type": "camera-off"]); cameraOn = false }
    }

    func scheduled(_ link: MeetingRelay, token id: UUID, generation value: Int) {
        guard relay === link, token == id, !muted else { return }
        if generation != value { generation = value; playing = 0 }
        playing += 1
    }

    func finished(_ link: MeetingRelay, token id: UUID, generation value: Int, reply: UInt32, end: Double) {
        guard relay === link, token == id, generation == value, playing > 0, replies.latest == reply else { return }
        playedMs += 20
        if reportPlayback && sentSamples > 0 && (playing == 1 || playedMs % 200 == 0) {
            reportPosition(at: end, queuedMs: (playing - 1) * 20)
        }
        playing = max(0, playing - 1)
    }
}
