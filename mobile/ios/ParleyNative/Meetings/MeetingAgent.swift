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
    private var working = false
    private var reconnecting = false
    var presence: AgentPresenceState {
        AgentPresenceState.resolve(.meeting, connected: connected, reconnecting: reconnecting, failed: failure != nil,
                                   speaking: speaking, working: working, muted: muted)
    }
    private var playing = 0
    private var sentSamples = 0
    private var micEnd = 0.0
    private var reporting: Task<Void, Never>?
    private var capture: String?
    private var chat = ""
    private var api: ParleyAPI?
    private var relay: MeetingRelay?
    private var order = RelayOrder()
    private var retry = MeetingRetry()
    private var retryTask: Task<Void, Never>?
    private var activated = false
    private var socket: URLSessionWebSocketTask?
    private var token = UUID()
    private var profileObserver: Task<Void, Never>?
    private var preparing: Task<Void, Never>?
    private var watchdog: Task<Void, Never>?
    private var pending = 0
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

    func ready(_ link: MeetingRelay, capture id: String, audible: Bool, epoch: Int) {
        guard capture == id, available, order.accept(epoch) else { return }
        // A newer ready can overtake lost even when the graph reuses its relay.
        disconnect()
        relay = link
        self.audible = audible
        connect()
    }

    func lost(_ link: MeetingRelay, epoch: Int) {
        guard order.accept(epoch), relay === link else { return }
        disconnect()
        relay = nil
    }

    func unavailable(_ id: String?) {
        guard let id, capture == id else { return }
        let wasInvited = invited
        end()
        if wasInvited { failure = MeetingVoiceFailure.relay.message }
    }

    private var pendingInvite: UUID?

    func invite() {
        guard available, !invited, let capture else { return }
        failure = nil
        invited = true
        // A raw relay may already be ready. Wait for the recorder to decide
        // whether it survives before spending the single-use invite cookie.
        let request = UUID()
        pendingInvite = request
        NativeRecorder.shared.includeAgent(capture: capture) { [weak self] current in
            guard let self, self.pendingInvite == request else { return }
            self.pendingInvite = nil
            if self.relay !== current { self.relay = nil }
            self.connect()
        }
    }

    func remove() {
        pendingInvite = nil
        invited = false
        retry = MeetingRetry()
        reconnecting = false
        disconnect()
        muted = false
        failure = nil
    }

    private(set) var speakMode = "addressed"

    private var modeWrite: Task<Void, Never>?
    private var modeRevision = 0

    // The recorder owns one agent for its lifetime. Settings can change
    // before the first invitation and between socket connections.
    init() {
        profileObserver = LiveAgentProfile.observe { [weak self] fields in
            guard let self else { return }
            if let mode = fields.speakMode, self.modeWrite == nil {
                self.modeRevision += 1
                self.speakMode = mode
            }
            if self.connected { self.control(fields) }
        }
    }

    func loadSpeakMode(api settingsAPI: ParleyAPI? = nil) async {
        guard let api = settingsAPI ?? self.api, modeWrite == nil else { return }
        modeRevision += 1
        let revision = modeRevision
        guard let prefs = try? await api.prefs(), revision == modeRevision else { return }
        let mode = prefs["meetingAgentSpeak"] as? String ?? "addressed"
        if mode != speakMode {
            speakMode = mode
            control(.speak(mode))
        }
    }

    func setSpeakMode(_ mode: String, using settingsAPI: ParleyAPI? = nil) {
        guard let api = settingsAPI ?? self.api else { return }
        modeRevision += 1
        let revision = modeRevision
        let pendingWrite = modeWrite
        let previous = speakMode
        speakMode = mode
        control(.speak(mode))
        // VERIFY-COMPILE: Check MainActor isolation of serialized speaking preference writes.
        modeWrite = Task { @MainActor in
            await pendingWrite?.value
            defer { if revision == modeRevision { modeWrite = nil } }
            do { try await api.setPref("meetingAgentSpeak", mode) }
            catch {
                guard revision == modeRevision, speakMode == mode else { return }
                speakMode = previous
                if connected { control(.speak(previous)) }
            }
        }
    }

    func toggleMute() {
        muted.toggle()
        relay?.mute(muted || !audible, token: token)
        if connected { control(.mute(muted || !audible)) }
    }

    private func report(_ positions: [MeetingPlayout.Position], token id: UUID) {
        guard token == id else { return }
        playing = positions.reduce(0) { $0 + $1.queued }
        guard sentSamples > 0 else { return }
        for p in positions where p.ack && p.played > 0 {
            // VERIFY-COMPILE: Measure source-to-speaker latency against loopback on device.
            let end = p.end + (relay?.player.outputPresentationLatency ?? 0)
            let sample = sentSamples + Int(((end - micEnd) * 24000).rounded())
            control(.playback(p.id, played: p.played / 24, sample: max(0, sample), queued: p.queued / 24))
        }
    }

    private func disconnect() {
        token = UUID()
        retryTask?.cancel()
        retryTask = nil
        preparing?.cancel()
        preparing = nil
        watchdog?.cancel()
        watchdog = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        if connected && invited { reconnecting = true }
        connected = false
        working = false
        pending = 0
        reporting?.cancel()
        relay?.connect(nil)
        stalledSince = nil
        imagePending = false
        cameraOn = false
        sentSamples = 0
        playing = 0
        if let relay { NativeRecorder.shared.withRelay(relay) { $0.listen(nil) } }
    }

    private func fail(_ id: UUID, _ reason: MeetingVoiceFailure = .socket) {
        guard token == id else { return }
        guard invited, let delay = retry.delayMilliseconds(for: reason) else {
            remove()
            failure = reason.message
            return
        }
        disconnect()
        reconnecting = true
        let next = token
        // VERIFY-COMPILE: Check MainActor isolation of retry cancellation and token checks.
        retryTask = Task { @MainActor in
            do { try await Task.sleep(for: .milliseconds(delay)) } catch { return }
            guard token == next, invited else { return }
            retryTask = nil
            connect()
        }
    }

    private func connect() {
        guard retryTask == nil, pendingInvite == nil, invited, activated, socket == nil, relay != nil, let api, let capture else { return }
        let id = token
        guard preparing == nil else { return }
        guard let resource = api.absolute("/api/parley/captures/\(capture)/transcript") else { return fail(id, .invalidReply) }
        // VERIFY-COMPILE: Verify cookie storage and task cancellation across recorder replacements.
        preparing = Task {
            while let write = modeWrite { await write.value }
            guard token == id, !Task.isCancelled else { return }
            modeRevision += 1
            let revision = modeRevision
            var prefs = (try? await api.prefs()) ?? [:]
            guard token == id, !Task.isCancelled else { return }
            var access = URLRequest(url: resource, cachePolicy: .reloadIgnoringLocalCacheData)
            access.setValue("invite", forHTTPHeaderField: "X-Parley-Meeting")
            guard let (_, response) = try? await api.session.data(for: access) else { return fail(id) }
            guard let status = (response as? HTTPURLResponse)?.statusCode else { return fail(id, .invalidReply) }
            if status >= 500 || status == 408 { return fail(id, .server) }
            guard status == 204 else { return fail(id, .refused) }
            guard token == id, !Task.isCancelled else { return }
            preparing = nil
            prefs["meetingAgentSpeak"] = MeetingVoicePolicy.inviteMode(
                server: prefs["meetingAgentSpeak"] as? String, current: speakMode, changed: revision != modeRevision
            )
            open(api, capture: capture, id: id, prefs: prefs)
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
        guard let link = relay else { return fail(id) }
        // The recorder owns persistence and supplies the same wall clock on rejoin.
        let offset = MeetingRecorder.shared.startedAt.map { MeetingClock.milliseconds(since: $0, at: Date()) }
        control(.start(profile: LiveAgentProfile.fields(prefs), meeting: agentName(prefs["agentName"] as? String),
                       capture: capture, chat: chat, muted: muted || !audible, offset: offset,
                       echoCancelled: link.captureMode == .voiceProcessed))
        watchdog = Task {
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(15)) } catch { return }
                guard token == id, connected else { return fail(id, .timeout) }
                if Date().timeIntervalSince(lastPong) > 30 { return fail(id, .timeout) }
                ws.sendPing { error in
                    Task { @MainActor in
                        guard self.token == id else { return }
                        if error != nil { return self.fail(id) }
                        self.lastPong = Date()
                        // A flapping socket can reach ready without surviving a ping.
                        self.retry = MeetingRetry()
                    }
                }
            }
        }
        link.connect(id, muted: muted || !audible)
        reporting = Task.detached { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(100)) } catch { return }
                let positions = link.positions(id)
                await self?.report(positions, token: id)
            }
        }
        Task.detached { [weak self] in
            do {
                var ready = false
                while true {
                    switch try await ws.receive() {
                    case .data(let packet):
                        guard ready else { await self?.fail(id, .invalidReply); return }
                        link.receive(packet, token: id)
                    case .string(let json):
                        let event: VoiceProtocol
                        do {
                            guard let decoded = try VoiceProtocol.decode(Data(json.utf8), transport: .socket, policy: .receiving) else { continue }
                            event = decoded
                        } catch VoiceProtocol.Failure.invalid {
                            await self?.fail(id, .invalidReply)
                            return
                        }
                        if event.kind == .ready { ready = event.speakControl }
                        link.event(event, token: id)
                        // VERIFY-COMPILE: Check the decoded event crossing to MainActor in the app target.
                        if ![VoiceProtocol.Kind.reply, .end, .interrupted].contains(event.kind) {
                            await self?.receive(event, id: id)
                        }
                    @unknown default: await self?.fail(id); return
                    }
                }
            } catch { await self?.fail(id) }
        }
    }

    private var lastPong = Date.distantPast

    private func receive(_ event: VoiceProtocol, id: UUID) {
        guard token == id, let relay else { return }
        switch event.kind {
        case .ready:
            guard event.speakControl else { return fail(id, .speakControl) }
            lastPong = Date()
            reconnecting = false
            connected = true
            control(.mute(muted || !audible))
            NativeRecorder.shared.withRelay(relay) { $0.listen(id) }
        case .delegation:
            if let state = event.state, let step = LiveCallState.Delegation(rawValue: state), step != .answering {
                working = step == .started
            }
        case .state:
            if let state = event.state {
                if state == "ready" { sentSamples = 0; reconnecting = false }
                if state == "reconnecting" { reconnecting = true; working = false }
                if state == "ended" || state == "failed" { fail(id, .server) }
            }
        case .error: fail(id, .serverError(code: event.code))
        default: break
        }
    }

    private func control(_ object: VoiceProtocol) {
        guard let socket, let data = try? object.encode(transport: .socket) else { return }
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
        guard let data = try? VoiceProtocol.photo(jpeg).encode(transport: .socket) else { imagePending = false; return }
        socket.send(.string(String(decoding: data, as: UTF8.self))) { error in
            Task { @MainActor in
                guard self.token == id else { return }
                self.imagePending = false
                if error != nil { self.fail(id) }
            }
        }
    }

    func cameraOff() {
        if cameraOn { control(.photoOff); cameraOn = false }
    }

}
