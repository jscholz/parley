import AVFoundation

/// One relay per engine generation. Player operations run only on the
/// recorder queue. The worker owns conversion.
final class MeetingRelay {
    static let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
    let player = AVAudioPlayerNode()
    private let worker = DispatchQueue(label: "ai.parley.meeting.copy")
    private let slot = DispatchSemaphore(value: 1)
    private var scratch = [Float](repeating: 0, count: 16384)
    private var pcm = MeetingPCM()
    private var until = 0.0
    private var epoch = 0
    private var token: UUID?
    private var announced = false
    private var checkedRoute = false

    func listen(_ id: UUID?) {
        flush()
        token = id
        worker.async { self.pcm = MeetingPCM() }
    }

    func flush() {
        epoch += 1
        until = 0
        if player.isPlaying { player.stop() }
    }

    func invalidate() {
        listen(nil)
        announced = false
        Task { @MainActor in MeetingRecorder.shared.agent.lost(self) }
    }

    func offer(_ buffer: AVAudioPCMBuffer, time: AVAudioTime, capture: String) {
        guard time.isHostTimeValid, let channels = buffer.floatChannelData else { return }
        if !announced {
            announced = true
            let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
            checkedRoute = outputs.count == 1 && outputs.first?.portType == .builtInSpeaker
            let audible = checkedRoute
            Task { @MainActor in MeetingRecorder.shared.agent.ready(self, capture: capture, audible: audible) }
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

    func play(_ packet: Data, token: UUID, received: Double) {
        let now = AVAudioTime.seconds(forHostTime: mach_absolute_time())
        guard self.token == token, checkedRoute, now - received < 0.2, until - now < 0.24,
              let engine = player.engine, engine.isRunning,
              let buffer = AVAudioPCMBuffer(pcmFormat: Self.format, frameCapacity: 480),
              let out = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = 480
        packet.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            for i in 0..<480 {
                out[i] = Float(Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: 4 + 2 * i, as: Int16.self))) / 32768
            }
        }
        let start = max(now + 0.025, until)
        until = start + 0.020
        // VERIFY-COMPILE: Check outputPresentationLatency against speaker playout on device.
        let end = until + player.outputPresentationLatency
        let reply = packet.prefix(4).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
        let generation = epoch
        // VERIFY-COMPILE: Check host-time scheduling and dataPlayedBack callback on the device SDK.
        let when = AVAudioTime(hostTime: AVAudioTime.hostTime(forSeconds: start))
        if !player.isPlaying { player.play() }
        player.scheduleBuffer(buffer, at: when, options: [], completionCallbackType: .dataPlayedBack) { [weak self] _ in
            guard let self else { return }
            Task { @MainActor in MeetingRecorder.shared.agent.finished(self, token: token, generation: generation, reply: reply, end: end) }
        }
        Task { @MainActor in MeetingRecorder.shared.agent.scheduled(self, token: token, generation: generation) }
    }
}
