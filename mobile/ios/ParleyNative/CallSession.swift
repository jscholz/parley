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
    var legacyStyle = CallStyle.streaming
    var serverVoice = true
    private var capabilities: CallCapabilities?
    private var checked = Date.distantPast
    private var preference = UserDefaults.standard.string(forKey: "parley.callStyle").flatMap(CallStyle.init(rawValue:))
    var styles: [CallStyle] { CallCapabilities.styles(capabilities) }
    var selection: CallStyle {
        get { (preference ?? legacyStyle).resolved(in: styles) }
        set {
            preference = newValue
            UserDefaults.standard.set(newValue.rawValue, forKey: "parley.callStyle")
        }
    }
    private(set) var style = CallStyle.streaming
    var voices: [String: String] = [:]
    private var useServerVoice = true
    private(set) var live = LiveCallState()
    private(set) var showNotice = false
    let camera = LiveCamera()
    private var recorder: Dictation?
    private var recordedTurn = RecordedTurn()
    private var reply = RecordedReply()
    private weak var reading: ReplyPlayer?
    private var audioConfigured = false

    func refreshStyles(api: ParleyAPI) async {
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
    private var lastKeepalive = Date()
    private var channelDeadline: Date?

    // MARK: Start and stop

    func start(chat: String, api: ParleyAPI, voice: String, keyterms: [String]) async {
        guard phase == .idle, !Self.inProgress else { return }
        error = nil
        guard !MeetingRecorder.shared.isRecording, !NativeRecorder.shared.isRunning else {
            error = "A meeting is being recorded. Stop it before starting a call."
            return
        }
        Self.current = self
        phase = .connecting
        let run = generation
        style = selection
        self.api = api
        chatID = chat
        attempt = 0
        if Date().timeIntervalSince(checked) > 60 { await refreshStyles(api: api) }
        guard generation == run else { return }
        guard !styles.isEmpty else { return fail("No call styles are configured on this server.") }
        style = selection
        useServerVoice = serverVoice
        self.voice = capabilities?.voice(defaultVoice: voice, choices: voices) ?? voice
        self.keyterms = capabilities == nil || capabilities?.stt?.capabilities.contains("keyterms") == true ? keyterms : []
        let allowed = await AVAudioApplication.requestRecordPermission()
        guard generation == run else { return }
        guard allowed else { return fail("Microphone access is off. Turn it on in Settings › Parley.") }
        if style != .duplex {
            let settings = await api.callSettings()
            guard generation == run else { return }
            sendWord = settings.sendWord
            silence = settings.silence
            sendDelay = settings.sendDelay
        }
        UIApplication.shared.isIdleTimerDisabled = true
        AudioSessionController.shared.noteCapture(active: true)
        audioConfigured = true
        if style == .turnBased { return await listen() }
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
        if audioConfigured { AudioSessionController.shared.endCapture(); audioConfigured = false }
        live = LiveCallState()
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
        if style == .turnBased { return finishRecording() }
        guard style == .streaming else { return }
        guard !turn.isEmpty || !turn.shown.isEmpty else { return }
        dispatch(turn.shown)
    }

    func toggleMute() {
        if style == .turnBased {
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
        mic?.isEnabled = !muted
    }

    /// Stop the agent talking (the user tapped, rather than spoke over it).
    func interrupt() {
        if style == .turnBased { reading?.stop(); return }
        guard ttsPlaying || phase == .speaking else { return }
        barge()
    }

    // MARK: Turn-based (one whole recording, then re-arm)

    private func listen() async {
        guard isActive, style == .turnBased, !muted else { return }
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
        guard style == .turnBased, let chatID, let api, case .envelope(let envelope) = event,
              let text = reply.receive(envelope, chatID: chatID),
              phase == .thinking || (phase == .listening && !recordedTurn.hasSpeech) else { return }
        recorder?.cancel()
        recorder = nil
        phase = .speaking
        reading = player
        player.toggle(Message(id: -3, key: envelope.messageID, text: text, date: nil),
                      chat: chatID, api: api, voice: voice, title: "Parley")
        if player.playingID == nil { playbackEnded() }
    }

    func playbackEnded() {
        guard style == .turnBased, phase == .speaking else { return }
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
        if style == .duplex { channelDeadline = Date().addingTimeInterval(35) }

        do {
            let offer = try await peer.offer(for: RTCMediaConstraints(mandatoryConstraints: ["OfferToReceiveAudio": "true"], optionalConstraints: nil))
            guard run == generation else { return }
            try await peer.setLocalDescription(offer)
            guard run == generation else { return }
            guard let body = style.offer(sdp: offer.sdp, chatID: chatID, serverVoice: useServerVoice,
                                         voice: voice, keyterms: keyterms) else { return }
            let (answer, status) = await api.rtc("offer", body)
            guard run == generation else {
                if let id = answer["peer_id"] as? String { await api.rtc("close", ["peer_id": id]) }
                return
            }
            guard status == 200, let sdp = answer["sdp"] as? String, let id = answer["peer_id"] as? String else {
                let reason = ((answer["error"] as? [String: Any])?["message"] as? String) ?? (answer["error"] as? String)
                if style == .duplex { return fail(LiveCallState.offerError(status, detail: reason)) }
                return connectionLost(reason ?? (status == 0 ? "The server can't be reached." : "The audio bridge refused the call (HTTP \(status))."))
            }
            peerID = id
            try await peer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp))
            guard run == generation else { return }
            let waiting = queuedCandidates
            queuedCandidates = []
            for candidate in waiting { send(candidate) }
            lastKeepalive = Date()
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
        camera.stop()
        camera.send = nil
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

    private func fail(_ message: String) {
        hangUp()
        error = message
    }

    /// The connection dropped or could not be made: try again a few times, then give up and say why.
    private func connectionLost(_ reason: String) {
        guard phase != .idle else { return }
        // The bridge reconnects the model itself. A second live offer would start a second recording.
        if style == .duplex { return fail("Live call ended: " + reason) }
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
        case .connected, .completed:
            attempt = 0
            if style != .duplex && (phase == .connecting || phase == .reconnecting) { phase = .listening }
        case .failed: connectionLost("the connection failed")
        case .closed:
            if style == .duplex { hangUp() }
        default: break
        }
    }

    fileprivate func channelOpened(generation run: Int) {
        guard run == generation else { return }
        guard style == .duplex else {
            channel?.sendData(RTCDataBuffer(data: CallCommand.bargeQuery, isBinary: false))
            return
        }
        channelDeadline = nil
        let key = "parley.liveRecordingNoticeSeen"
        showNotice = !UserDefaults.standard.bool(forKey: key)
        UserDefaults.standard.set(true, forKey: key)
        camera.send = { [weak self] pieces in
            guard let channel = self?.channel, channel.readyState == .open else { return false }
            if pieces.first != CameraFrames.off && channel.bufferedAmount > CameraFrames.backlogLimit { return false }
            return pieces.allSatisfy { channel.sendData(RTCDataBuffer(data: $0, isBinary: false)) }
        }
        if camera.wanted, UIApplication.shared.applicationState != .background { camera.start() }
    }

    fileprivate func channelClosed(generation run: Int) {
        guard run == generation, style == .duplex else { return }
        hangUp()
    }

    fileprivate func received(_ data: Data, generation run: Int) {
        guard run == generation, phase != .idle else { return }
        if style == .duplex {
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
            if active && !ttsPlaying { ttsSince = now }
            ttsPlaying = active
            if active { phase = .speaking } else {
                restoreVolume()
                if phase == .speaking { phase = .listening }
            }
        case .speechActive(let active):
            // The user is talking over the agent: stop it. Not in the first half second (its own first syllable can
            // trip the detector), and not again straight after the last time.
            if active, ttsPlaying, now.timeIntervalSince(ttsSince) > 0.5, now.timeIntervalSince(lastBarge) > 2 { barge() }
        case .linkQuality(let degraded):
            poorLink = degraded
        case .bargeVAD, .transcriberDown, .transcriberUp, .unknown:
            break
        }
    }

    private func dispatch(_ text: String) {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        turn.clear()
        heard = ""
        sendAt = nil
        guard !body.isEmpty, let channel, channel.readyState == .open else { return }
        channel.sendData(RTCDataBuffer(data: CallCommand.dispatch(body, messageID: TranscriptStore.mintMessageID()), isBinary: false))
        phase = .thinking
        Haptics.tap()
    }

    private func barge() {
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
                if let deadline = self.channelDeadline, now >= deadline {
                    return self.fail(LiveCallState.offerError(0, detail: nil))
                }
                if let due = self.sendAt, now >= due {
                    self.sendAt = nil
                    // Still ends with the send word, and nothing more is being said: send it.
                    if let body = self.turn.endingWith(sendWord: self.sendWord) { self.dispatch(body) }
                }
                if self.style == .streaming, !self.ttsPlaying, let body = self.turn.afterSilence(of: self.silence, now: now) { self.dispatch(body) }
                if self.silenced, now.timeIntervalSince(self.lastBarge) > 3 { self.restoreVolume() }
                // The bridge drops a call ten minutes after the last candidate it was sent, however busy the call
                // is. An empty candidate counts, so one is sent every four minutes.
                if let peerID = self.peerID, let api = self.api, now.timeIntervalSince(self.lastKeepalive) > 240 {
                    self.lastKeepalive = now
                    Task { await api.rtc("ice", ["peer_id": peerID, "candidate": NSNull()]) }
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
        Task { @MainActor [session, generation] in session?.iceCandidate(candidate, generation: generation) }
    }

    func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        Task { @MainActor [session, generation] in session?.iceState(newState, generation: generation) }
    }

    func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        if dataChannel.readyState == .closed {
            Task { @MainActor [session, generation] in session?.channelClosed(generation: generation) }
        }
        guard dataChannel.readyState == .open else { return }
        Task { @MainActor [session, generation] in session?.channelOpened(generation: generation) }
    }

    func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        let data = buffer.data
        Task { @MainActor [session, generation] in session?.received(data, generation: generation) }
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

/// The bar that replaces the composer during a call.
struct CallBar: View {
    let call: CallSession

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if call.style == .duplex {
                livePanel
            }
            buttons
        }
        .padding(Theme.Space.sm)
    }

    private var livePanel: some View {
        VStack(alignment: .leading, spacing: 4) {
            if call.showNotice {
                Text("Live calls are recorded. Both voices, the transcript and snapshots while the camera is on are kept with this chat.")
            }
            if let note = call.camera.message ?? call.live.note { Text(note).foregroundStyle(Theme.Colors.danger) }
            if !call.live.caption.isEmpty {
                Text(call.live.caption).font(Theme.Fonts.small).lineLimit(2).truncationMode(.head)
                    .foregroundStyle(Theme.Colors.text)
            }
        }
        .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
        .padding(.horizontal, Theme.Space.sm)
    }

    private var buttons: some View {
        HStack(spacing: Theme.Space.sm) {
            Button { call.toggleMute() } label: {
                Image(systemName: call.muted ? "mic.slash.fill" : "mic.fill").frame(width: 40, height: 40)
                    .foregroundStyle(call.muted ? Theme.Colors.danger : Theme.Colors.text)
                    .background(Theme.Colors.surfaceRaised, in: Circle())
            }
            .disabled(call.style == .turnBased && call.phase != .listening)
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
                if call.style == .duplex {
                    HStack(spacing: 4) {
                        Circle().fill(call.live.recording == .on ? Theme.Colors.danger : Theme.Colors.textSecondary)
                            .frame(width: 7, height: 7)
                        Text(call.live.recordingLabel).font(Theme.Fonts.caption)
                    }.accessibilityElement(children: .combine)
                } else {
                    Text(call.poorLink ? "Weak connection" : hint)
                        .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                        .lineLimit(1).truncationMode(.tail)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if call.style == .duplex {
                Button(action: call.camera.toggle) {
                    Image(systemName: call.camera.active ? "video.fill" : "video.slash.fill")
                        .foregroundStyle(call.camera.active ? Theme.Colors.accent : Theme.Colors.text)
                        .frame(width: 40, height: 40).background(Theme.Colors.surfaceRaised, in: Circle())
                }
                .disabled(call.camera.send == nil)
                .accessibilityLabel(call.camera.active ? "Camera off" : "Camera on")
            } else if call.phase == .speaking {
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
        call.style == .turnBased ? call.phase == .listening && !call.muted : !call.heard.isEmpty
    }

    private var status: String {
        switch call.phase {
        case .idle: return ""
        case .connecting: return "Connecting…"
        case .listening: return call.muted ? "Muted" : "Listening"
        case .thinking: return call.style == .duplex ? "Asking your agent…" : "Working…"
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
            if call.style == .turnBased {
                return call.silence > 0 ? "Tap send or pause for \(Int(call.silence)) s." : "Tap send when done."
            }
            let quiet = call.silence > 0 ? " or pause for \(Int(call.silence)) s" : ""
            return "Say “\(call.sendWord)” to send\(quiet)."
        case .speaking: return call.style == .turnBased ? "Tap to interrupt." : "Talk over it to interrupt."
        default: return " "
        }
    }
}

struct CallButton: View {
    let call: CallSession
    let start: () -> Void

    private var video: Bool { call.selection == .duplex && call.camera.wanted }

    var body: some View {
        HStack(spacing: 0) {
            Menu {
                Picker("Call style", selection: Binding(get: { call.selection }, set: { call.selection = $0 })) {
                    ForEach(call.styles, id: \.self) { style in
                        Text(style.label).tag(style)
                    }
                }
                .pickerStyle(.inline)
                if call.selection == .duplex {
                    Toggle("Camera", systemImage: "video", isOn: Binding(get: { call.camera.wanted }, set: { call.camera.wanted = $0 }))
                }
            } label: {
                Image(systemName: "chevron.down").font(.footnote.weight(.semibold))
                    .frame(width: 30, height: 44).contentShape(Rectangle())
            }
            .accessibilityLabel("Call style, " + call.selection.label)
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
            .accessibilityLabel(video ? "Start a Duplex video call" : "Start a call, " + call.selection.label)
        }
    }
}
