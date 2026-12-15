import AVFoundation
import SwiftUI
import WebRTC

/// A hands-free call with the agent. The phone sends the microphone to the audio bridge over WebRTC and plays what
/// comes back; the bridge transcribes, posts the turn to the chat, and speaks the reply. What the phone decides is
/// when the user's turn is over (the send word, or a silence) and when to cut the agent off (the user talks over it).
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

    // MARK: Start and stop

    func start(chat: String, api: ParleyAPI, voice: String, keyterms: [String]) async {
        guard phase == .idle else { return }
        error = nil
        guard !NativeRecorder.shared.isRunning else {
            error = "A meeting is being recorded. Stop it before starting a call."
            return
        }
        guard await AVAudioApplication.requestRecordPermission() else {
            error = "Microphone access is off. Turn it on in Settings › Parley."
            return
        }
        self.api = api
        self.voice = voice
        self.keyterms = keyterms
        chatID = chat
        attempt = 0
        phase = .connecting
        let settings = await api.callSettings()
        sendWord = settings.sendWord
        silence = settings.silence
        sendDelay = settings.sendDelay
        UIApplication.shared.isIdleTimerDisabled = true
        await connect()
        startTicker()
    }

    func hangUp() {
        guard phase != .idle else { return }
        keepLeftover()
        let old = peerID
        teardown()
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
        guard !turn.isEmpty || !turn.shown.isEmpty else { return }
        dispatch(turn.shown)
    }

    func toggleMute() {
        muted.toggle()
        mic?.isEnabled = !muted
    }

    /// Stop the agent talking (the user tapped, rather than spoke over it).
    func interrupt() {
        guard ttsPlaying || phase == .speaking else { return }
        barge()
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

        do {
            let offer = try await peer.offer(for: RTCMediaConstraints(mandatoryConstraints: ["OfferToReceiveAudio": "true"], optionalConstraints: nil))
            try await peer.setLocalDescription(offer)
            var body: [String: Any] = ["sdp": offer.sdp, "type": "offer", "mode": "talk", "chat_id": chatID, "keyterms": keyterms]
            if !voice.isEmpty { body["voice"] = voice }
            let (answer, status) = await api.rtc("offer", body)
            guard run == generation else { return }
            guard status == 200, let sdp = answer["sdp"] as? String, let id = answer["peer_id"] as? String else {
                let reason = ((answer["error"] as? [String: Any])?["message"] as? String) ?? (answer["error"] as? String)
                return connectionLost(reason ?? (status == 0 ? "The server can't be reached." : "The audio bridge refused the call (HTTP \(status))."))
            }
            try await peer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp))
            guard run == generation else { return }
            peerID = id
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
        config.categoryOptions = [.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker]
        RTCAudioSessionConfiguration.setWebRTC(config)
    }

    private func teardown() {
        generation += 1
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
        keepLeftover()
        teardown()
        turn.clear()
        heard = ""
        phase = .idle
        chatID = nil
        ticker?.cancel()
        ticker = nil
        UIApplication.shared.isIdleTimerDisabled = false
        error = message
    }

    /// The connection dropped or could not be made: try again a few times, then give up and say why.
    private func connectionLost(_ reason: String) {
        guard phase != .idle else { return }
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
            if phase == .connecting || phase == .reconnecting { phase = .listening }
        case .failed: connectionLost("the connection failed")
        case .closed: break
        default: break
        }
    }

    fileprivate func channelOpened(generation run: Int) {
        guard run == generation else { return }
        channel?.sendData(RTCDataBuffer(data: CallCommand.bargeQuery, isBinary: false))
    }

    fileprivate func received(_ data: Data, generation run: Int) {
        guard run == generation, phase != .idle else { return }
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
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    private func barge() {
        lastBarge = Date()
        channel?.sendData(RTCDataBuffer(data: CallCommand.barge, isBinary: false))
        // Silence what is already on its way to the speaker; it comes back when the bridge says it has stopped.
        remoteSource?.volume = 0
        silenced = true
        phase = .listening
        UIImpactFeedbackGenerator(style: .rigid).impactOccurred()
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
                guard let self, self.phase != .idle else { return }
                let now = Date()
                if let due = self.sendAt, now >= due {
                    self.sendAt = nil
                    // Still ends with the send word, and nothing more is being said: send it.
                    if let body = self.turn.endingWith(sendWord: self.sendWord) { self.dispatch(body) }
                }
                if !self.ttsPlaying, let body = self.turn.afterSilence(of: self.silence, now: now) { self.dispatch(body) }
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
        // One row, about the composer pill's height. What is heard is shown only in the chat's dictating
        // bubble; on hang-up an unsent turn goes back into the composer (CallSession.leftover).
        HStack(spacing: Theme.Space.sm) {
            Button { call.toggleMute() } label: {
                Image(systemName: call.muted ? "mic.slash.fill" : "mic.fill").frame(width: 40, height: 40)
                    .foregroundStyle(call.muted ? Theme.Colors.danger : Theme.Colors.text)
                    .background(Theme.Colors.surfaceRaised, in: Circle())
            }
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
                        .foregroundStyle(call.heard.isEmpty ? Theme.Colors.textSecondary : .white)
                        .background(call.heard.isEmpty ? Theme.Colors.surfaceRaised : Theme.Colors.accent, in: Circle())
                }
                .disabled(call.heard.isEmpty)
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
        .padding(.horizontal, Theme.Space.sm).padding(.vertical, Theme.Space.sm)
    }

    private var status: String {
        switch call.phase {
        case .idle: return ""
        case .connecting: return "Connecting…"
        case .listening: return call.muted ? "Muted" : "Listening"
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
            let quiet = call.silence > 0 ? " or pause for \(Int(call.silence)) s" : ""
            return "Say “\(call.sendWord)” to send\(quiet)."
        case .speaking: return "Talk over it to interrupt."
        default: return " "
        }
    }
}
