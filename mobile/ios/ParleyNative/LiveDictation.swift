import AVFoundation
import SwiftUI
import WebRTC

/// Live dictation (2026-12-17, as Claude's app does it): the microphone streams to the audio bridge in its
/// transcription-only `stream` mode — the same one the web composer's live dictation uses — and the words appear in
/// the composer as they are spoken, where the caret is, while the text box stays editable. Nothing is sent to the
/// agent; the composer decides what to do with the words.
///
/// `onWords(text, final)`: the phrase in progress (replaced on each update) and, when the bridge finishes a phrase,
/// the final wording. `levels` drives the waveform (the outgoing track's audio level, polled from WebRTC stats).
@MainActor @Observable
final class LiveDictation {
    enum State: Equatable { case idle, connecting, listening, finishing }

    private(set) var state: State = .idle
    private(set) var error: String?
    private(set) var levels: [Double] = Array(repeating: 0, count: Dictation.waveformBars)
    private(set) var since = Date()
    var isActive: Bool { state != .idle }

    /// Called with each update: the in-progress phrase (final == false) or a finished one (final == true).
    var onWords: ((String, Bool) -> Void)?

    private static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        return RTCPeerConnectionFactory()
    }()

    private var api: ParleyAPI?
    private var peer: RTCPeerConnection?
    private var channel: RTCDataChannel?
    private var mic: RTCAudioTrack?
    /// Waiting for the bridge's one-pass transcript (two-pass dictation).
    private var finishWaiter: (id: String, resume: (String?) -> Void)?
    private var relay: LiveRelay?
    private var peerID: String?
    private var queued: [RTCIceCandidate] = []
    private var generation = 0
    private var poller: Task<Void, Never>?
    /// The phrase in progress, committed as final when dictation is stopped before the bridge finishes it.
    private var pending = ""
    /// The bridge can repeat a phrase's final; a repeat is dropped.
    private var lastFinal = ""

    func start(chat: String?, api: ParleyAPI, keyterms: [String]) async {
        guard state == .idle else { return }
        error = nil
        guard !NativeRecorder.shared.isRunning else { error = "A meeting is being recorded."; return }
        guard await AVAudioApplication.requestRecordPermission() else {
            error = "Microphone access is off. Turn it on in Settings › Parley."
            return
        }
        self.api = api
        pending = ""
        lastFinal = ""
        since = Date()
        levels = Array(repeating: 0, count: Dictation.waveformBars)
        state = .connecting
        generation += 1
        let run = generation

        let config = RTCAudioSessionConfiguration.webRTC()
        config.category = AVAudioSession.Category.playAndRecord.rawValue
        config.mode = AVAudioSession.Mode.default.rawValue
        config.categoryOptions = [.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker]
        RTCAudioSessionConfiguration.setWebRTC(config)

        let rtc = RTCConfiguration()
        rtc.sdpSemantics = .unifiedPlan
        rtc.iceServers = []
        let relay = LiveRelay(owner: self, generation: run)
        guard let peer = Self.factory.peerConnection(with: rtc, constraints: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil), delegate: relay) else {
            return fail("Couldn't start dictation.")
        }
        self.relay = relay
        self.peer = peer
        let source = Self.factory.audioSource(with: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: [
            "googEchoCancellation": "false", "googNoiseSuppression": "false", "googAutoGainControl": "false", "googHighpassFilter": "false",
        ]))
        let track = Self.factory.audioTrack(with: source, trackId: "dictation")
        peer.add(track, streamIds: ["dictation"])
        mic = track
        let channelConfig = RTCDataChannelConfiguration()
        channelConfig.isOrdered = true
        channel = peer.dataChannel(forLabel: "events", configuration: channelConfig)
        channel?.delegate = relay

        do {
            let offer = try await peer.offer(for: RTCMediaConstraints(mandatoryConstraints: ["OfferToReceiveAudio": "false"], optionalConstraints: nil))
            try await peer.setLocalDescription(offer)
            var body: [String: Any] = ["sdp": offer.sdp, "type": "offer", "mode": "stream", "keyterms": keyterms]
            if let chat { body["chat_id"] = chat }
            let (answer, status) = await api.rtc("offer", body)
            guard run == generation else { return }
            guard status == 200, let sdp = answer["sdp"] as? String, let id = answer["peer_id"] as? String else {
                return fail(status == 0 ? "The server can't be reached." : "The audio bridge refused dictation (HTTP \(status)).")
            }
            try await peer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp))
            guard run == generation else { return }
            peerID = id
            for candidate in queued { send(candidate) }
            queued = []
            startPolling(run)
        } catch {
            guard run == generation else { return }
            fail(error.localizedDescription)
        }
    }

    /// Stop listening. The phrase still in progress is kept as said (it becomes final).
    func stop() {
        guard state != .idle else { return }
        let last = pending.trimmingCharacters(in: .whitespacesAndNewlines)
        pending = ""
        if !last.isEmpty { onWords?(last, true) }
        close()
    }

    /// Two-pass dictation (2026-12-17): stop listening, then ask the bridge for the whole dictation transcribed in one
    /// pass (as memo mode and meetings do: punctuation from the whole thought, not from pauses). Returns that text,
    /// or nil when it could not be had (the live text then stays). The phrase in progress is kept meanwhile.
    func finish() async -> String? {
        guard state != .idle else { return nil }
        let last = pending.trimmingCharacters(in: .whitespacesAndNewlines)
        pending = ""
        if !last.isEmpty { onWords?(last, true) }
        mic?.isEnabled = false
        guard let channel, channel.readyState == .open else { close(); return nil }
        state = .finishing
        let id = UUID().uuidString
        let text: String? = await withCheckedContinuation { done in
            var resumed = false
            let resume: (String?) -> Void = { value in
                guard !resumed else { return }
                resumed = true
                done.resume(returning: value)
            }
            finishWaiter = (id, resume)
            let body = (try? JSONSerialization.data(withJSONObject: ["type": "dictation-finish", "id": id])) ?? Data()
            channel.sendData(RTCDataBuffer(data: body, isBinary: false))
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(12))
                guard let self, self.finishWaiter?.id == id else { return }
                self.finishWaiter = nil
                resume(nil)
            }
        }
        close()
        return text
    }

    /// Stop and drop the phrase in progress (finished phrases stay in the text).
    func cancel() {
        guard state != .idle else { return }
        pending = ""
        onWords?("", false)
        close()
    }

    private func close() {
        let old = peerID
        generation += 1
        poller?.cancel()
        poller = nil
        channel?.delegate = nil
        channel?.close()
        channel = nil
        peer?.close()
        peer = nil
        relay = nil
        mic = nil
        peerID = nil
        queued = []
        state = .idle
        if let waiter = finishWaiter { finishWaiter = nil; waiter.resume(nil) }
        if let old, let api { Task { await api.rtc("close", ["peer_id": old]) } }
    }

    private func fail(_ message: String) {
        close()
        error = message
    }

    private func send(_ candidate: RTCIceCandidate) {
        guard let peerID, let api else { return queued.append(candidate) }
        var body: [String: Any] = ["candidate": candidate.sdp, "sdpMLineIndex": Int(candidate.sdpMLineIndex)]
        if let mid = candidate.sdpMid { body["sdpMid"] = mid }
        Task { await api.rtc("ice", ["peer_id": peerID, "candidate": body]) }
    }

    /// The waveform: the outgoing track's audio level ten times a second.
    private func startPolling(_ run: Int) {
        poller?.cancel()
        poller = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(100))
                guard let self, run == self.generation, let peer = self.peer else { return }
                let level: Double = await withCheckedContinuation { done in
                    peer.statistics { report in
                        let value = report.statistics.values.first { $0.type == "media-source" }?.values["audioLevel"] as? NSNumber
                        done.resume(returning: value?.doubleValue ?? 0)
                    }
                }
                guard run == self.generation else { return }
                self.levels.removeFirst()
                self.levels.append(min(1, sqrt(level) * 1.4))
            }
        }
    }

    // MARK: From the connection

    fileprivate func candidate(_ c: RTCIceCandidate, _ run: Int) { if run == generation { send(c) } }

    fileprivate func ice(_ s: RTCIceConnectionState, _ run: Int) {
        guard run == generation else { return }
        if s == .connected || s == .completed { if state == .connecting { state = .listening } }
        if s == .failed { fail("Dictation lost its connection.") }
    }

    fileprivate func received(_ data: Data, _ run: Int) {
        guard run == generation, state != .idle else { return }
        if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], object["type"] as? String == "dictation-final" {
            guard let waiter = finishWaiter, object["id"] as? String == waiter.id else { return }
            finishWaiter = nil
            waiter.resume(object["error"] == nil ? (object["text"] as? String ?? "") : nil)
            return
        }
        guard state != .finishing else { return }
        if case .userTranscript(let text, let final) = CallEvent.parse(data) {
            if final {
                pending = ""
                let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !t.isEmpty, t != lastFinal else { return }
                lastFinal = t
                onWords?(t, true)
            } else {
                pending = text
                onWords?(text, false)
            }
        }
    }
}

/// WebRTC delegate callbacks, hopped to the main actor and tagged with the connection they belong to.
private final class LiveRelay: NSObject, RTCPeerConnectionDelegate, RTCDataChannelDelegate {
    weak var owner: LiveDictation?
    let generation: Int
    init(owner: LiveDictation, generation: Int) { self.owner = owner; self.generation = generation }

    func peerConnection(_ p: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        Task { @MainActor [owner, generation] in owner?.candidate(candidate, generation) }
    }
    func peerConnection(_ p: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        Task { @MainActor [owner, generation] in owner?.ice(newState, generation) }
    }
    func dataChannel(_ d: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        let data = buffer.data
        Task { @MainActor [owner, generation] in owner?.received(data, generation) }
    }
    func dataChannelDidChangeState(_ d: RTCDataChannel) {}
    func peerConnection(_ p: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}
    func peerConnection(_ p: RTCPeerConnection, didAdd stream: RTCMediaStream) {}
    func peerConnection(_ p: RTCPeerConnection, didRemove stream: RTCMediaStream) {}
    func peerConnectionShouldNegotiate(_ p: RTCPeerConnection) {}
    func peerConnection(_ p: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}
    func peerConnection(_ p: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}
    func peerConnection(_ p: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {}
}
