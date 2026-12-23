import AVFoundation

/// The archive queue only touches microphone state. Socket operations are
/// serialized separately, including token checks across re-invitations.
final class MeetingRelay {
    let captureMode: MeetingCaptureMode

    init(captureMode: MeetingCaptureMode) {
        self.captureMode = captureMode
    }

    static let format = MeetingPlayout.format
    private let fifo = MeetingPlayout()
    lazy var player = fifo.source()
    private let output = DispatchQueue(label: "ai.parley.meeting.playout")
    private var socketID: UUID?
    private var suppressed = true

    func connect(_ id: UUID?, muted: Bool = true) {
        output.async {
            self.socketID = id
            self.suppressed = muted
            self.fifo.reset()
        }
    }

    func mute(_ muted: Bool, token: UUID) {
        output.async {
            guard self.socketID == token else { return }
            self.suppressed = muted
            if muted { self.fifo.cut() }
        }
    }

    func receive(_ packet: Data, token: UUID) {
        output.sync {
            guard socketID == token, !suppressed else { return fifo.reject("stale or muted") }
            fifo.append(packet)
        }
    }

    func event(_ event: [String: Any], token: UUID) {
        output.sync {
            guard socketID == token else { return }
            if event["state"] as? String == "reconnecting" { fifo.cut() }
            guard let id = event["reply_id"] as? UInt32 else { return }
            switch event["type"] as? String {
            case "live-reply":
                fifo.begin(id, ack: event["playback_ack"] as? Bool == true)
                if suppressed { fifo.cut(id) }
            case "live-reply-end": fifo.finish(id)
            case "live-interrupted": fifo.cut(id)
            default: break
            }
        }
    }

    func positions(_ token: UUID) -> [MeetingPlayout.Position] {
        output.sync { socketID == token ? fifo.positions() : [] }
    }

    private let worker = DispatchQueue(label: "ai.parley.meeting.copy")
    private let slot = DispatchSemaphore(value: 1)
    private var scratch = [Float](repeating: 0, count: 16384)
    private var pcm = MeetingPCM()
    private var token: UUID?
    private var announced = false
    private var checkedRoute = false

    func listen(_ id: UUID?) {
        token = id
        worker.async { self.pcm = MeetingPCM() }
    }

    // Shared across graph replacements. Only the serial recorder queue issues epochs.
    // VERIFY-COMPILE: Check queue-confined static storage under strict concurrency.
    private static var epoch = 0

    private func nextEpoch() -> Int {
        Self.epoch += 1
        return Self.epoch
    }

    func invalidate() {
        connect(nil)
        listen(nil)
        announced = false
        let epoch = nextEpoch()
        Task { @MainActor in MeetingRecorder.shared.agent.lost(self, epoch: epoch) }
    }

    func offer(_ buffer: AVAudioPCMBuffer, time: AVAudioTime, capture: String) {
        guard time.isHostTimeValid, let channels = buffer.floatChannelData else { return }
        if !announced {
            announced = true
            let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
            checkedRoute = outputs.count == 1 && outputs.first?.portType == .builtInSpeaker
            let audible = checkedRoute
            let epoch = nextEpoch()
            Task { @MainActor in MeetingRecorder.shared.agent.ready(self, capture: capture, audible: audible, epoch: epoch) }
        }
        let n = Int(buffer.frameLength)
        guard let token, n > 0, n <= 16384, slot.wait(timeout: .now()) == .success else { return }
        let rate = buffer.format.sampleRate
        let start = AVAudioTime.seconds(forHostTime: time.hostTime)
        let count = Int(buffer.format.channelCount)
        scratch.withUnsafeMutableBufferPointer { dst in
            for i in 0..<n {
                var value: Float = 0
                for c in 0..<count { value += channels[c][i] }
                dst[i] = value / Float(count)
            }
        }
        worker.async { [self] in
            let packets = scratch.withUnsafeBufferPointer {
                pcm.push(UnsafeBufferPointer(rebasing: $0.prefix(n)), rate: rate, at: start)
            }
            let end = pcm.packetEnd
            Task { @MainActor in
                defer { self.slot.signal() }
                MeetingRecorder.shared.agent.send(packets, token: token, end: end)
            }
        }
    }

}
