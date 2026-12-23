import AVFoundation
import SwiftUI
import WebRTC

/// One microphone owner. Streaming and Duplex share the peer, audio routing and ordered
/// data channel. Only Streaming dispatches turns. The Duplex model handles its own turns.
@MainActor @Observable
final class CallSession {
    enum Phase: Equatable {
        case idle
        case connecting
        /// Waiting for the user to speak.
        case listening
        /// The turn has been sent; the agent is working.
        case thinking
        case speaking
        case reconnecting
    }

    private(set) var phase: Phase = .idle
    private(set) var chatID: String?
    /// What the user has said this turn.
    private(set) var heard = ""
    private(set) var muted = false
    private(set) var poorLink = false
    private(set) var error: String?
    private(set) var sendWord = "over"
    /// Words heard but not sent when the call ended, waiting to be put in the composer for that chat. Ending a call
    /// stops the microphone, never the draft (2026-12-15: hanging up deleted a dictation).
    private(set) var leftover: (chat: String, text: String)?
    private(set) var silence: Double = 30
    /// After the send word, wait this long before sending; carrying on speaking cancels it.
    private var sendDelay: Double = 0
    private var sendAt: Date?

    var isActive: Bool { phase != .idle }

    // Reserve audio before any permission or network await, including for callers outside the chat.
    private static weak var current: CallSession?
    static var inProgress: Bool { current != nil }
    var legacyStyle = CallStyle.turnBased
    var legacyTranscription = true
    var legacyVoice = true
    var legacySensitivity = 50
    private var capabilities: CallCapabilities?
    private var checked = Date.distantPast
    private var preference = CallPreferences() {
        didSet { preference.save() }
    }
    private var voiceOverride = UserDefaults.standard.object(forKey: "parley.speakReplies") as? Bool
    private var sensitivityOverride = UserDefaults.standard.object(forKey: "parley.bargeSensitivity") as? Int
    #if DEBUG
    // Never assign selection or camera.wanted here. Both persist user preferences.
    fileprivate var isGallery = false

    static func gallery(listening: Bool) -> CallSession {
        let call = CallSession()
        call.isGallery = true
        if listening {
            call.phase = .listening
            call.transport = .duplex
            _ = call.live.receive(Data(#"{"type":"listening"}"#.utf8))
            call.micLevels = (0..<Dictation.waveformBars).map { 0.5 + 0.18 * sin(Double($0) * 1.7) }
        }
        return call
    }
    #endif

    var styles: [CallStyle] {
        #if DEBUG
        if isGallery { return CallStyle.allCases }
        #endif
        return CallCapabilities.styles(capabilities)
    }
    var selection: CallStyle {
        get {
            #if DEBUG
            if isGallery { return .realtime }
            #endif
            return (preference.style ?? legacyStyle).resolved(in: styles)
        }
        set {
            if preference.transcription == nil { preference.transcription = legacyTranscription }
            preference.style = newValue
        }
    }
    var liveTranscription: Bool {
        get { CallCapabilities.streams(capabilities, preferred: preference.transcription ?? legacyTranscription) }
        set { preference.transcription = newValue }
    }
    var canChooseTranscription: Bool {
        guard let capabilities else { return true }
        let caps = capabilities.stt?.capabilities ?? []
        return caps.contains("batch") && caps.contains("live")
    }
    var serverVoice: Bool {
        get { voiceOverride ?? legacyVoice }
        set { voiceOverride = newValue; UserDefaults.standard.set(newValue, forKey: "parley.speakReplies") }
    }
    var sensitivity: Int {
        get { sensitivityOverride ?? legacySensitivity }
        set { sensitivityOverride = newValue; UserDefaults.standard.set(newValue, forKey: "parley.bargeSensitivity") }
    }
    private var gate = BargeGate()
    private var selectedTransport: CallTransport {
        selection == .realtime ? .duplex : liveTranscription ? .streaming : .batch
    }
    private(set) var transport = CallTransport.streaming
    var voices: [String: String] = [:]
    private var useServerVoice = true
    private(set) var live = LiveCallState()
    private(set) var speechChat: String?
    private(set) var showNotice = false
    let camera = LiveCamera()
    private var recorder: Dictation?
    private var recordedTurn = RecordedTurn()
    private var reply = RecordedReply()
    private weak var reading: ReplyPlayer?
    private var audioConfigured = false

    private(set) var save = LiveCallSave.full
    private var profileObserver: Task<Void, Never>?
    private var prefsAPI: ParleyAPI?
    private var saveWrite: Task<Void, Never>?
    private var saveRevision = 0
    private var saveNeedsRetry = false

    func chooseSave(_ value: LiveCallSave) {
        guard let prefsAPI else { return }
        save = value
        saveNeedsRetry = false
        saveRevision += 1
        let revision = saveRevision
        let previous = saveWrite
        // VERIFY-COMPILE: check actor isolation for the chained preference writes in Xcode.
        saveWrite = Task { @MainActor in
            await previous?.value
            do {
                try await prefsAPI.setPref("liveCallSave", value.rawValue)
                if revision == saveRevision { saveWrite = nil }
            } catch {
                if revision == saveRevision {
                    saveWrite = nil
                    saveNeedsRetry = true
                    self.error = "Couldn’t sync the call save setting."
                }
            }
        }
    }

    private func refreshSave(api: ParleyAPI) async {
        prefsAPI = api
        let revision = saveRevision
        if saveNeedsRetry {
            chooseSave(save)
            return
        }
        guard saveWrite == nil, let choice = try? await api.liveCallSave(), revision == saveRevision else { return }
        save = choice
    }

    func refreshStyles(api: ParleyAPI) async {
        await refreshSave(api: api)
        if let speech = await api.callCapabilities() {
            capabilities = speech
            checked = Date()
        }
    }

    private static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        return RTCPeerConnectionFactory()
    }()

    private var api: ParleyAPI?
    private var voice = ""
    private var keyterms: [String] = []
    private(set) var micLevels: [Double] = []
    var locked = false
    var realtimeActive: Bool { isActive && transport == .duplex }
    private(set) var failedRealtime = false
    var presence: AgentPresenceState {
        if failedRealtime { return .failed }
        if phase == .connecting && !recovering { return .connecting }
        return live.presence(muted: muted, recovering: recovering)
    }

    // WebRTC owns the input audio unit. Read its local source and remote
    // receiver levels without opening another recorder or changing routes.
    private func sampleLevels() {
        let run = generation
        // VERIFY-COMPILE: check statistics(completionHandler:) on the pinned WebRTC framework.
        peer?.statistics { [weak self] report in
            func level(_ type: String) -> Double {
                report.statistics.values.filter { $0.type == type }
                    .compactMap { ($0.values["audioLevel"] as? NSNumber)?.doubleValue }.max() ?? 0
            }
            let input = level("media-source")
            let audible = level("inbound-rtp") > 0.006
            Task { @MainActor [weak self] in
                guard let self, self.generation == run else { return }
                self.micLevels.append(self.muted ? 0 : min(1, input * 8))
                if self.micLevels.count > Dictation.waveformBars { self.micLevels.removeFirst() }
                self.live.audible = audible
            }
        }
    }

    private var peer: RTCPeerConnection?
    private var channel: RTCDataChannel?
    private var mic: RTCAudioTrack?
    private var relay: Relay?
    private var peerID: String?
    private var queuedCandidates: [RTCIceCandidate] = []
    private var turn = CallTurn()
    private var ticker: Task<Void, Never>?
    private var attempt = 0
    /// Bumped on every (re)connection so callbacks from an earlier one are ignored.
    private var generation = 0

    private var ttsPlaying = false
    private var ttsSince = Date.distantPast
    private var lastBarge = Date.distantPast
    private var silenced = false
    private var nextKeepalive = Date.distantFuture
    private var channelDeadline: Date?
    private var connectivity = CallConnectivity()
    var recovering: Bool { connectivity.deadline != nil }

    // MARK: Start and stop

    func start(chat: String, api: ParleyAPI, voice: String, keyterms: [String]) async {
        guard phase == .idle, !Self.inProgress else { return }
        failedRealtime = false
        error = nil
        guard !MeetingRecorder.shared.isRecording, !NativeRecorder.shared.isRunning else {
            error = "A meeting is being recorded. Stop it before starting a call."
            return
        }
        Self.current = self
        phase = .connecting
        let run = generation
        transport = selectedTransport
        self.api = api
        chatID = chat
        attempt = 0
        if Date().timeIntervalSince(checked) > 60 { await refreshStyles(api: api) }
        else if transport == .duplex { await refreshSave(api: api) }
        guard generation == run else { return }
        guard !styles.isEmpty else { return fail("No call styles are configured on this server.") }
        transport = selectedTransport
        live = LiveCallState(save: save)
        speechChat = transport == .duplex ? chat : nil
        useServerVoice = serverVoice
        self.voice = capabilities?.voice(defaultVoice: voice, choices: voices) ?? voice
        self.keyterms = capabilities == nil || capabilities?.stt?.capabilities.contains("keyterms") == true ? keyterms : []
        let allowed = await AVAudioApplication.requestRecordPermission()
        guard generation == run else { return }
        guard allowed else { return fail("Microphone access is off. Turn it on in Settings › Parley.") }
        if transport != .duplex {
            let settings = await api.callSettings()
            guard generation == run else { return }
            sendWord = settings.sendWord
            silence = settings.silence
            sendDelay = settings.sendDelay
        }
        UIApplication.shared.isIdleTimerDisabled = true
        AudioSessionController.shared.noteCapture(active: true)
        audioConfigured = true
        if transport == .batch { return await listen() }
        startTicker()
        await connect()
    }

    func hangUp() {
        guard phase != .idle else { return }
        keepLeftover()
        recorder?.cancel()
        recorder = nil
        reply = RecordedReply()
        reading?.stop()
        reading = nil
        Self.current = nil
        let old = peerID
        teardown()
        // WebRTC deactivates its own audio unit after peer.close(). A synchronous
        // category change here would race that teardown and reactivate the session.
        if audioConfigured { AudioSessionController.shared.noteCapture(active: false); audioConfigured = false }
        micLevels = []
        locked = false
        // Keep the heard prefix only for lines confirmed by the server.
        live.endSpeech()
        showNotice = false
        sendAt = nil
        turn.clear()
        phase = .idle
        chatID = nil
        heard = ""
        muted = false
        poorLink = false
        ticker?.cancel()
        ticker = nil
        UIApplication.shared.isIdleTimerDisabled = false
        if let old, let api { Task { await api.rtc("close", ["peer_id": old]) } }
    }

    /// Send what has been said so far without waiting for the send word or the silence.
    func sendNow() {
        if transport == .batch { return finishRecording() }
        guard transport == .streaming else { return }
        guard !turn.isEmpty || !turn.shown.isEmpty else { return }
        dispatch(turn.shown)
    }

    func toggleMute() {
        if transport == .batch {
            guard phase == .listening else { return }
            muted.toggle()
            if muted {
                recorder?.cancel()
                recorder = nil
            } else {
                phase = .connecting
                Task { await listen() }
            }
            return
        }
        muted.toggle()
        if muted { micLevels = [] }
        mic?.isEnabled = !muted
    }

    /// Stop the agent talking (the user tapped, rather than spoke over it).
    func interrupt() {
        if transport == .batch { reading?.stop(); return }
        guard ttsPlaying || phase == .speaking else { return }
        barge()
    }

    // MARK: Turn-based (one whole recording, then re-arm)

    private func listen() async {
        guard isActive, transport == .batch, !muted else { return }
        let clip = Dictation()
        recorder = clip
        recordedTurn = RecordedTurn()
        clip.onLevel = { [weak self] level in
            guard let self, self.recordedTurn.sample(level, at: Date(), silence: self.silence) else { return }
            self.finishRecording()
        }
        await clip.start { self.recorder === clip }
        guard recorder === clip else { return }
        guard clip.isRecording else { return fail(clip.error ?? "Couldn't start recording.") }
        phase = .listening
    }

    private func finishRecording() {
        guard let clip = recorder, phase == .listening, clip.isRecording, let api, let chatID else { return }
        phase = .thinking
        // A late reply to the previous turn must not discard the recording being transcribed.
        reply = RecordedReply()
        error = nil
        Task {
            let text = await clip.finish(api: api, keyterms: keyterms)
            guard recorder === clip else { return }
            if let text {
                turn.hear(text, final: true, now: Date())
                let body = turn.endingWith(sendWord: sendWord) ?? text
                turn.clear()
                if !body.isEmpty {
                    if useServerVoice { reply.expect() }
                    do {
                        try await api.send(chat: chatID, text: body, messageID: TranscriptStore.mintMessageID(), voice: true)
                    } catch {
                        guard recorder === clip else { return }
                        leftover = (chatID, body)
                        return fail(error.localizedDescription)
                    }
                }
            } else {
                error = clip.error
            }
            guard recorder === clip else { return }
            await listen()
        }
    }

    /// Pause the batch recorder for playback to avoid sending the agent its own reply.
    /// If another turn has already started, keep recording the user instead.
    func chatEvent(_ event: LiveEvent, player: ReplyPlayer, voice: String) {
        if let speechChat, case .envelope(let envelope) = event,
           envelope.chatID == speechChat, envelope.type == "live_rows" {
            live.confirm(envelope.spoken)
            return
        }
        guard transport == .batch, let chatID, let api, case .envelope(let envelope) = event,
              let text = reply.receive(envelope, chatID: chatID),
              phase == .thinking || (phase == .listening && !recordedTurn.hasSpeech) else { return }
        recorder?.cancel()
        recorder = nil
        phase = .speaking
        reading = player
        player.toggle(Message(id: -3, key: envelope.messageID, text: text, date: nil),
                      chat: chatID, api: api, voice: voice, title: agentRoleLabel())
        if player.playingID == nil { playbackEnded() }
    }

    func playbackEnded() {
        guard transport == .batch, phase == .speaking else { return }
        reading = nil
        phase = .listening
        if !muted {
            phase = .connecting
            Task { await listen() }
        }
    }

    // MARK: Connection

    private func connect() async {
        guard let api, let chatID else { return }
        generation += 1
        let run = generation
        configureAudio()
        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        config.iceServers = []          // the tailnet is the path; no STUN or TURN, as on the web
        let relay = Relay(session: self, generation: run)
        guard let peer = Self.factory.peerConnection(with: config, constraints: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil), delegate: relay) else {
            return fail("Couldn't set up the call.")
        }
        self.relay = relay
        self.peer = peer
        peerID = nil
        queuedCandidates = []

        // Echo cancellation on (the agent must not hear itself); noise suppression and gain control off, which is
        // what the bridge's voice detection expects.
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: [
            "googEchoCancellation": "true", "googNoiseSuppression": "false", "googAutoGainControl": "false", "googHighpassFilter": "false",
        ])
        let source = Self.factory.audioSource(with: constraints)
        let track = Self.factory.audioTrack(with: source, trackId: "mic")
        track.isEnabled = !muted
        peer.add(track, streamIds: ["call"])
        mic = track

        let channelConfig = RTCDataChannelConfiguration()
        channelConfig.isOrdered = true
        channel = peer.dataChannel(forLabel: "events", configuration: channelConfig)
        channel?.delegate = relay
        channelDeadline = Date().addingTimeInterval(35)

        do {
            let offer = try await peer.offer(for: RTCMediaConstraints(mandatoryConstraints: ["OfferToReceiveAudio": "true"], optionalConstraints: nil))
            guard run == generation else { return }
            try await peer.setLocalDescription(offer)
            guard run == generation else { return }
            guard var body = transport.offer(sdp: offer.sdp, chatID: chatID, serverVoice: useServerVoice,
                                         voice: voice, keyterms: keyterms, save: live.save) else { return }
            // VERIFY-COMPILE: Verify the profile fetch across the async offer boundary.
            if transport == .duplex {
                let prefs = try? await api.prefs()
                guard run == generation else { return }
                body.merge(LiveAgentProfile.fields(prefs ?? [:])) { _, new in new }
            }
            let (answer, status) = await api.rtc("offer", body)
            guard run == generation else {
                if let id = answer["peer_id"] as? String { await api.rtc("close", ["peer_id": id]) }
                return
            }
            guard status == 200, let sdp = answer["sdp"] as? String, let id = answer["peer_id"] as? String else {
                let reason = ((answer["error"] as? [String: Any])?["message"] as? String) ?? (answer["error"] as? String)
                if transport == .duplex { return fail(LiveCallState.offerError(status, detail: reason)) }
                return connectionLost(reason ?? (status == 0 ? "The server can't be reached." : "The audio bridge refused the call (HTTP \(status))."))
            }
            peerID = id
            try await peer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp))
            guard run == generation else { return }
            let waiting = queuedCandidates
            queuedCandidates = []
            for candidate in waiting { send(candidate) }
            nextKeepalive = Date().addingTimeInterval(240)
        } catch {
            guard run == generation else { return }
            connectionLost(error.localizedDescription)
        }
    }

    private func configureAudio() {
        // Voice-chat mode gives the system's echo canceller; the speaker is the default, a headset wins if present.
        let config = RTCAudioSessionConfiguration.webRTC()
        config.category = AVAudioSession.Category.playAndRecord.rawValue
        config.mode = AVAudioSession.Mode.voiceChat.rawValue
        config.categoryOptions = AudioSessionController.options(for: .playAndRecord).subtracting(.mixWithOthers)
        RTCAudioSessionConfiguration.setWebRTC(config)
    }

    private func teardown() {
        generation += 1
        channelDeadline = nil
        nextKeepalive = .distantFuture
        connectivity = CallConnectivity()
        gate = BargeGate()
        camera.stop()
        camera.report = nil
        camera.send = nil
        profileObserver?.cancel()
        profileObserver = nil
        channel?.delegate = nil
        channel?.close()
        channel = nil
        peer?.close()
        peer = nil
        relay = nil
        mic = nil
        peerID = nil
        queuedCandidates = []
        ttsPlaying = false
        silenced = false
        // The turn survives a reconnect: words said before a dropout are still the user's draft.
    }

    /// Hand what was heard (finished phrases and the one in progress) to the composer.
    private func keepLeftover() {
        let text = turn.shown.trimmingCharacters(in: .whitespacesAndNewlines)
        if let chatID, !text.isEmpty { leftover = (chatID, text) }
    }

    /// The composer has taken the leftover words.
    func takeLeftover() -> String? {
        defer { leftover = nil }
        return leftover?.text
    }

    func dismissError() { error = nil; failedRealtime = false }

    private func fail(_ message: String) {
        failedRealtime = realtimeActive && live.link != .ended
        hangUp()
        error = message
    }

    /// The connection dropped or could not be made: try again a few times, then give up and say why.
    private func connectionLost(_ reason: String) {
        guard phase != .idle else { return }
        // The bridge reconnects the model itself. A second live offer would start a second recording.
        if transport == .duplex { return fail("Live call ended: " + reason) }
        attempt += 1
        guard attempt <= 6 else { return fail("The call dropped: \(reason)") }
        let old = peerID
        teardown()
        phase = .reconnecting
        let run = generation
        Task {
            if let old, let api { await api.rtc("close", ["peer_id": old]) }
            try? await Task.sleep(for: .milliseconds(min(800 * attempt, 4000)))
            guard run == generation, phase == .reconnecting else { return }
            await connect()
        }
    }

    private func send(_ candidate: RTCIceCandidate) {
        guard let peerID, let api else { return queuedCandidates.append(candidate) }
        var body: [String: Any] = ["candidate": candidate.sdp, "sdpMLineIndex": Int(candidate.sdpMLineIndex)]
        if let mid = candidate.sdpMid { body["sdpMid"] = mid }
        Task { await api.rtc("ice", ["peer_id": peerID, "candidate": body]) }
    }

    // MARK: Events from the connection

    fileprivate func iceCandidate(_ candidate: RTCIceCandidate, generation run: Int) {
        guard run == generation else { return }
        send(candidate)
    }

    fileprivate func iceState(_ state: RTCIceConnectionState, generation run: Int) {
        guard run == generation else { return }
        switch state {
        case .disconnected:
            connectivity.disconnected(now: Date())
        case .connected, .completed:
            connectivity.connected()
            if transport != .duplex && (phase == .connecting || phase == .reconnecting) { phase = .listening }
        case .failed: connectionLost("the connection failed")
        case .closed: connectionLost("the peer closed unexpectedly.")
        default: break
        }
    }

    fileprivate func channelOpened(generation run: Int) {
        guard run == generation else { return }
        channelDeadline = nil
        attempt = 0
        guard transport == .duplex else {
            channel?.sendData(RTCDataBuffer(data: CallCommand.bargeQuery, isBinary: false))
            return
        }
        profileObserver?.cancel()
        profileObserver = LiveAgentProfile.observe { [weak self] fields in
            guard let data = try? JSONSerialization.data(withJSONObject: fields) else { return }
            self?.channel?.sendData(RTCDataBuffer(data: data, isBinary: false))
        }
        let key = "parley.liveRecordingNoticeSeen"
        showNotice = live.save == .full && !UserDefaults.standard.bool(forKey: key)
        if showNotice { UserDefaults.standard.set(true, forKey: key) }
        camera.report = { [weak self] message in self?.live.showNote(message) }
        camera.send = { [weak self] pieces in
            guard let channel = self?.channel, channel.readyState == .open else { return false }
            if pieces.first != CameraFrames.off && channel.bufferedAmount > CameraFrames.backlogLimit { return false }
            return pieces.allSatisfy { channel.sendData(RTCDataBuffer(data: $0, isBinary: false)) }
        }
        if camera.wanted { camera.start() }
    }

    fileprivate func channelClosed(generation run: Int) {
        guard run == generation else { return }
        connectionLost("the data channel closed unexpectedly.")
    }

    func keepGoing() {
        guard channel?.sendData(RTCDataBuffer(data: LiveCallState.keepalive, isBinary: false)) == true else {
            return live.showNote("Couldn’t reach the voice server. Try again.")
        }
        live.clearIdleWarning()
    }

    fileprivate func received(_ data: Data, generation run: Int) {
        guard run == generation, phase != .idle else { return }
        if transport == .duplex {
            if let reason = live.receive(data) { return fail(reason) }
            poorLink = live.poorLink
            switch live.link {
            case .connecting: phase = .connecting
            case .reconnecting: phase = .reconnecting
            case .ready: phase = live.asking ? .thinking : .listening
            default: break
            }
            return
        }
        let now = Date()
        switch CallEvent.parse(data) {
        case .userTranscript(let text, let final):
            // While the agent is speaking the microphone hears the agent; what it "says" is not the user's turn.
            // The exception is the moment after the user cut it off.
            if ttsPlaying && now.timeIntervalSince(lastBarge) > 1.5 { return }
            turn.hear(text, final: final, now: now)
            heard = turn.shown
            if phase == .thinking && !text.isEmpty { phase = .listening }
            if final, let body = turn.endingWith(sendWord: sendWord) {
                if sendDelay > 0 { sendAt = now.addingTimeInterval(sendDelay) } else { dispatch(body) }
            }
        case .assistantSpeaking:
            phase = .speaking
        case .assistantDone:
            break
        case .listening:
            if phase != .thinking || !ttsPlaying { phase = turn.isEmpty && phase == .thinking ? .thinking : .listening }
            if phase == .speaking { phase = .listening }
        case .ttsPlaying(let active):
            if active && !ttsPlaying { ttsSince = now; gate = BargeGate() }
            ttsPlaying = active
            if active { phase = .speaking } else {
                restoreVolume()
                if phase == .speaking { phase = .listening }
            }
        case .speechActive(let active):
            gate.speech(active && ttsPlaying, now: now)
        case .linkQuality(let degraded):
            poorLink = degraded
        case .bargeVAD, .transcriberDown, .transcriberUp, .unknown:
            break
        }
    }

    private func dispatch(_ text: String) {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard connectivity.deadline == nil, let channel, channel.readyState == .open else { return }
        if !body.isEmpty {
            let command = CallCommand.dispatch(body, messageID: TranscriptStore.mintMessageID())
            guard channel.sendData(RTCDataBuffer(data: command, isBinary: false)) else { return }
        }
        turn.clear()
        heard = ""
        sendAt = nil
        guard !body.isEmpty else { return }
        phase = .thinking
        Haptics.tap()
    }

    private func barge() {
        gate = BargeGate()
        lastBarge = Date()
        channel?.sendData(RTCDataBuffer(data: CallCommand.barge, isBinary: false))
        // Silence what is already on its way to the speaker; it comes back when the bridge says it has stopped.
        remoteSource?.volume = 0
        silenced = true
        phase = .listening
        Haptics.tap(.rigid)
    }

    private var remoteSource: RTCAudioSource? {
        (peer?.transceivers.first { $0.mediaType == .audio }?.receiver.track as? RTCAudioTrack)?.source
    }

    private func restoreVolume() {
        guard silenced else { return }
        silenced = false
        remoteSource?.volume = 1
    }

    /// Four times a second: has the user been quiet long enough to send the turn; should the volume come back;
    /// is it time to remind the bridge the call is alive.
    private func startTicker() {
        ticker?.cancel()
        ticker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled, let self, self.phase != .idle else { return }
                let now = Date()
                if let deadline = self.connectivity.deadline, now >= deadline {
                    self.connectionLost("the connection dropped.")
                    continue
                }
                if let deadline = self.channelDeadline, now >= deadline {
                    self.connectionLost("the voice server didn’t respond.")
                    continue
                }
                if self.transport == .duplex {
                    self.sampleLevels()
                    self.live.tick(now)
                }
                if self.ttsPlaying, now.timeIntervalSince(self.ttsSince) > 0.5,
                   now.timeIntervalSince(self.lastBarge) > 2, self.gate.shouldInterrupt(now: now, sensitivity: self.sensitivity) {
                    self.barge()
                }
                if let due = self.sendAt, now >= due {
                    self.sendAt = nil
                    // Still ends with the send word, and nothing more is being said: send it.
                    if let body = self.turn.endingWith(sendWord: self.sendWord) { self.dispatch(body) }
                }
                if self.transport == .streaming, !self.ttsPlaying, let body = self.turn.afterSilence(of: self.silence, now: now) { self.dispatch(body) }
                if self.silenced, now.timeIntervalSince(self.lastBarge) > 3 { self.restoreVolume() }
                // The bridge drops a call ten minutes after the last candidate it was sent, however busy the call
                // is. An empty candidate counts, so one is sent every four minutes.
                if let peerID = self.peerID, let api = self.api, now >= self.nextKeepalive {
                    self.nextKeepalive = now.addingTimeInterval(240)
                    let run = self.generation
                    Task {
                        let (_, status) = await api.rtc("ice", ["peer_id": peerID, "candidate": NSNull()])
                        guard run == self.generation else { return }
                        switch self.connectivity.keepalive(status: status) {
                        case .ok: break
                        case .retry: self.nextKeepalive = Date().addingTimeInterval(5)
                        case .lost: self.connectionLost(status == 404 ? "the server lost the call." : "the server can’t be reached.")
                        }
                    }
                }
            }
        }
    }
}

/// WebRTC calls back on its own threads; this hands each event to the session on the main actor.
private final class Relay: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
    weak var session: CallSession?
    let generation: Int

    init(session: CallSession, generation: Int) {
        self.session = session
        self.generation = generation
    }

    func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        DispatchQueue.main.async { [weak session, generation] in session?.iceCandidate(candidate, generation: generation) }
    }

    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        DispatchQueue.main.async { [weak session, generation] in session?.iceState(newState, generation: generation) }
    }

    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        if dataChannel.readyState == .closed {
            DispatchQueue.main.async { [weak session, generation] in session?.channelClosed(generation: generation) }
        }
        guard dataChannel.readyState == .open else { return }
        DispatchQueue.main.async { [weak session, generation] in session?.channelOpened(generation: generation) }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        let data = buffer.data
        DispatchQueue.main.async { [weak session, generation] in session?.received(data, generation: generation) }
    }

    func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
}

extension ParleyAPI {
    /// One call to the audio bridge's signalling (`/api/rtc/<what>`): the JSON answer and the HTTP status (0 when
    /// the server was not reached).
    @discardableResult
    func rtc(_ what: String, _ body: [String: Any]) async -> ([String: Any], Int) {
        guard let url = absolute("/api/rtc/" + what) else { return ([:], 0) }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        guard let (data, response) = try? await session.data(for: request) else { return ([:], 0) }
        let object = (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
        return (object, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }
}

/// Turn-based call controls and connection status.
struct CallBar: View {
    let call: CallSession

    var body: some View {
        buttons.padding(Theme.Space.sm)
    }

    private var buttons: some View {
        HStack(spacing: Theme.Space.sm) {
            Button { call.toggleMute() } label: {
                Image(systemName: call.muted ? "mic.slash.fill" : "mic.fill").frame(width: 40, height: 40)
                    .foregroundStyle(call.muted ? Theme.Colors.danger : Theme.Colors.text)
                    .background(Theme.Colors.surfaceRaised, in: Circle())
            }
            .disabled(call.transport == .batch && call.phase != .listening)
            .accessibilityLabel(call.muted ? "Unmute" : "Mute")
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: Theme.Space.xs) {
                    Circle().fill(dot).frame(width: 8, height: 8)
                    Text(status).font(Theme.Fonts.small.weight(.semibold))
                    if call.poorLink {
                        Image(systemName: "wifi.exclamationmark").font(Theme.Fonts.caption).foregroundStyle(Color.orange)
                            .accessibilityLabel("Weak connection")
                    }
                }
                Text(call.poorLink ? "Weak connection" : hint)
                    .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                    .lineLimit(1).truncationMode(.tail)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if call.phase == .speaking {
                Button { call.interrupt() } label: {
                    Image(systemName: "hand.raised.fill").frame(width: 40, height: 40)
                        .background(Theme.Colors.surfaceRaised, in: Circle())
                }
                .accessibilityLabel("Stop talking")
            } else {
                Button { call.sendNow() } label: {
                    Image(systemName: "arrow.up").font(.body.weight(.semibold)).frame(width: 40, height: 40)
                        .foregroundStyle(!canSend ? Theme.Colors.textSecondary : .white)
                        .background(!canSend ? Theme.Colors.surfaceRaised : Theme.Colors.accent, in: Circle())
                }
                .disabled(!canSend)
                .accessibilityLabel("Send now")
            }
            Button { call.hangUp() } label: {
                Image(systemName: "phone.down.fill").frame(width: 52, height: 40)
                    .foregroundStyle(.white).background(Theme.Colors.danger, in: Capsule())
            }
            .accessibilityLabel("End call")
        }
        .buttonStyle(.plain)
        .foregroundStyle(Theme.Colors.text)
    }

    private var canSend: Bool {
        call.transport == .batch ? call.phase == .listening && !call.muted : !call.recovering && !call.heard.isEmpty
    }

    private var status: String {
        if call.recovering { return "Reconnecting…" }
        switch call.phase {
        case .idle: return ""
        case .connecting: return "Connecting…"
        case .listening:
            return call.muted ? "Muted" : "Listening"
        case .thinking: return "Working…"
        case .speaking: return "Speaking"
        case .reconnecting: return "Reconnecting…"
        }
    }

    private var dot: Color {
        switch call.phase {
        case .listening: return call.muted ? Theme.Colors.danger : Theme.Colors.accent
        case .speaking: return Color.blue
        case .thinking: return Color.orange
        default: return Theme.Colors.textSecondary
        }
    }

    private var hint: String {
        switch call.phase {
        case .listening:
            if call.transport == .batch {
                return call.silence > 0 ? "Tap send or pause for \(Int(call.silence)) s." : "Tap send when done."
            }
            let quiet = call.silence > 0 ? " or pause for \(Int(call.silence)) s" : ""
            return "Say “\(call.sendWord)” to send\(quiet)."
        case .speaking: return call.transport == .batch || call.sensitivity == 0 ? "Tap to interrupt." : "Talk over it to interrupt."
        default: return " "
        }
    }
}

struct RealtimeStatus: View {
    let call: CallSession

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(call.presence.label).font(Theme.Fonts.small.weight(.semibold))
                if call.poorLink { Image(systemName: "wifi.exclamationmark").accessibilityLabel("Weak connection") }
                Waveform(levels: call.micLevels).frame(maxWidth: .infinity, minHeight: 26, maxHeight: 26)
            }
            if call.live.recording == .off || call.live.recording == .unknown {
                Text(call.live.recordingLabel).foregroundStyle(Theme.Colors.danger)
            } else if call.showNotice {
                Text("Live calls are recorded. Both voices, the transcript and snapshots while the camera is on are kept with this chat.")
            }
            if let deadline = call.live.idleDeadline {
                TimelineView(.periodic(from: .now, by: 1)) { tick in
                    let seconds = ceil(deadline.timeIntervalSince(tick.date))
                    HStack {
                        Text(seconds > 0 ? "Call ends in \(Int(exactly: seconds) ?? 60) s ·" : "Call ending…")
                        Button("Keep going", action: call.keepGoing).foregroundStyle(Theme.Colors.accent)
                    }
                }
            }
            if call.camera.paused { Text("Camera paused") }
            if let note = call.live.note { Text(note).foregroundStyle(Theme.Colors.danger) }
        }
        .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
        .padding(.horizontal, Theme.Space.sm)
    }
}

struct CallMuteButton: View {
    let call: CallSession

    var body: some View {
        Button { call.toggleMute() } label: {
            Image(systemName: call.muted ? "mic.slash.fill" : "mic")
                .foregroundStyle(call.muted ? Theme.Colors.danger : Theme.Colors.text)
                .frame(width: 40, height: 44)
        }.accessibilityLabel(call.muted ? "Unmute" : "Mute")
    }
}

struct CallButton: View {
    let call: CallSession
    let start: () -> Void

    @AppStorage(AdvancedSettings.key) private var advanced = false
    private var video: Bool {
        #if DEBUG
        if call.isGallery { return false }
        #endif
        return call.selection == .realtime && call.camera.wanted
    }

    @State private var showingOptions = false

    var body: some View {
        HStack(spacing: 0) {
            if call.realtimeActive {
                Button { call.hangUp() } label: {
                    Image(systemName: "phone.down.fill").font(.system(size: 15))
                        .foregroundStyle(Theme.Colors.onDanger)
                        .frame(width: 30, height: 30).background(Theme.Colors.danger, in: Circle())
                        .frame(width: 44, height: 44)
                }
                .accessibilityLabel("End the call")
            } else {
                startButton
            }
        }
    }

    @ViewBuilder private var startButton: some View {
        Button(action: start) {
            if video {
                Image(systemName: "video.fill").font(.system(size: 15)).foregroundStyle(Theme.Colors.onAccent)
                    .frame(width: 30, height: 30).background(Theme.Colors.accent, in: Circle())
                    .frame(width: 40, height: 44)
            } else {
                Image(systemName: "waveform.circle.fill").font(.system(size: 30)).symbolRenderingMode(.palette)
                    .foregroundStyle(Theme.Colors.onAccent, Theme.Colors.accent).frame(width: 40, height: 44)
            }
        }
        .accessibilityLabel(video ? "Start a Realtime video call" : "Start a call, " + call.selection.label)
        if advanced || call.styles.count > 1 || call.selection == .realtime {
            Button { showingOptions = true } label: {
                Image(systemName: "chevron.down").font(.footnote.weight(.semibold))
                    .frame(width: 30, height: 44).contentShape(Rectangle())
            }
            .accessibilityLabel("Call options, " + call.selection.label)
            .popover(isPresented: $showingOptions) {
                ViewThatFits(in: .vertical) {
                    options(advanced: advanced).fixedSize(horizontal: false, vertical: true)
                    ScrollView { options(advanced: advanced) }
                }
                .frame(idealWidth: 320, maxWidth: 320)
                .presentationCompactAdaptation(.popover)
            }
        }
    }

    func options(advanced: Bool) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if call.styles.count > 1 {
                Text("Call style").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                    .padding(.horizontal, 10)
                ForEach(call.styles, id: \.self) { style in
                    option(style.label, icon: style == .realtime ? "waveform" : "bubble.left.and.bubble.right",
                           detail: style == .realtime ? "A voice model talks with you and asks the agent"
                                                     : "The agent answers after you finish speaking, read aloud",
                           checked: call.selection == style, highlight: true) { call.selection = style }
                }
            }
            if call.selection == .realtime {
                // Separates the call style from Realtime's own settings, as the line above Live transcription
                // does for Turn-based.
                if call.styles.count > 1 { Divider().padding(.vertical, 4) }
                option("Camera", icon: "video", checked: video) { call.camera.wanted.toggle() }
                HStack(spacing: 10) {
                    Image(systemName: "record.circle").frame(width: 22).foregroundStyle(.secondary)
                    Toggle("Record audio", isOn: Binding(get: { call.save == .full },
                                                          set: { call.chooseSave($0 ? .full : .text) }))
                        .toggleStyle(.switch)
                }
                .padding(.horizontal, 10).frame(minHeight: 44)
            }
            if advanced {
                if call.styles.count > 1 || call.selection == .realtime { Divider().padding(.vertical, 4) }
                option("Live transcription", icon: "captions.bubble",
                       detail: call.liveTranscription ? "As you speak (mic and calls)" : "When you stop (mic and calls)",
                       checked: call.liveTranscription) { call.liveTranscription.toggle() }
                    .disabled(!call.canChooseTranscription)
                    .opacity(call.canChooseTranscription ? 1 : 0.5)
                if call.selection == .turnBased {
                    option("Speak replies", icon: "speaker.wave.2", checked: call.serverVoice) { call.serverVoice.toggle() }
                    VStack(spacing: 0) {
                        HStack(spacing: 10) {
                            Image(systemName: "slider.horizontal.3").frame(width: 22).foregroundStyle(.secondary)
                            Text("Barge sensitivity")
                            Spacer()
                            Text(call.sensitivity == 0 ? "Off" : "\(call.sensitivity)%").monospacedDigit()
                        }
                        Slider(value: Binding(get: { Double(call.sensitivity) }, set: { call.sensitivity = Int($0) }),
                               in: 0...100, step: 5)
                            .accessibilityLabel("Barge sensitivity")
                    }
                    .padding(10)
                    .disabled(!call.liveTranscription || !call.serverVoice)
                }
            }
        }
        .font(.subheadline)
        .padding(10)
    }

    private func option(_ title: String, icon: String, detail: String? = nil, checked: Bool,
                        highlight: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: icon).frame(width: 22).foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title).fontWeight(highlight && checked ? .semibold : .regular)
                    if let detail { Text(detail).font(.caption).foregroundStyle(.secondary) }
                }
                .multilineTextAlignment(.leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "checkmark").fontWeight(.semibold).foregroundStyle(Theme.Colors.accent)
                    .frame(width: 22).opacity(checked ? 1 : 0).accessibilityHidden(true)
            }
            .padding(.horizontal, 10).padding(.vertical, 7)
            .frame(minHeight: 44)
            .background(Theme.Colors.accent.opacity(highlight && checked ? 0.1 : 0), in: RoundedRectangle(cornerRadius: 10))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(checked ? .isSelected : [])
    }
}
