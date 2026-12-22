import Foundation

enum MeetingVoicePolicy {
    static let joinKey = "parley.meetingJoin"

    static func available(in styles: [CallStyle]) -> Bool {
        styles.contains(.realtime)
    }

    static func autoInvite(landing: Bool, defaults: UserDefaults = .standard) -> Bool {
        landing && defaults.bool(forKey: joinKey)
    }
}

enum MeetingVoiceFailure: String {
    case refused = "invitation refused"
    case speakControl = "no speak control"
    case socket = "connection failed"
    case timeout = "connection timed out"
    case invalidReply = "invalid server reply"
    case server = "voice server error"
    case relay = "audio relay failed"

    var message: String { "\(agentRoleLabel()) unavailable — \(rawValue)" }

    static func serverError(code: String?) -> Self {
        switch code {
        case "forbidden", "unauthorized": return .refused
        case "no_speak_control", "speak_control_required": return .speakControl
        default: return .server
        }
    }
}

/// Bridge replies carry an increasing turn number. A completed or cancelled
/// turn can never be reopened by a delayed packet on the same socket.
struct MeetingReplies {
    private(set) var latest: UInt32 = 0
    private var active = false

    mutating func begin(_ id: UInt32) -> Bool {
        guard id > latest else { return false }
        latest = id
        active = true
        return true
    }

    mutating func interrupt() { active = false }

    func accepts(_ packet: Data) -> Bool {
        active && packet.count == 964 && packet.prefix(4).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) } == latest
    }
}

/// Continuous fractional box filter. Keep both the partial input interval
/// and the partial output packet across taps (including 44.1 kHz input).
struct MeetingPCM {
    private var weight = 0.0
    private var sum = 0.0
    private var frame: [Float] = []
    private var start = 0.0
    private var next: Double?
    private var reference = [Float](repeating: 0, count: 24000)
    private var end = 0

    mutating func rendered(_ samples: [Float], at time: Double) {
        let first = Int(time * 24000)
        for index in max(end, first - reference.count)..<max(first, end) { reference[index % reference.count] = 0 }
        for (i, x) in samples.enumerated() { reference[(first + i) % reference.count] = x }
        end = first + samples.count
    }

    // Single-path echo estimate on the disposable copy only. Keep near-end
    // speech, including during playback. Search around the predicted DAC time.
    private func cleaned(at first: Int) -> [Float] {
        guard first < end + 960, first > end - reference.count + 960 else { return frame }
        var best: Float = 0
        var gain: Float = 0
        var position = 0
        let energy = frame.reduce(Float(0)) { $0 + $1 * $1 }
        guard energy > 0.00001 else { return frame }
        for lag in stride(from: -240, through: 960, by: 4) {
            let base = first - lag
            guard base >= 0, base + 480 <= end else { continue }
            var dot: Float = 0, power: Float = 0
            for i in stride(from: 0, to: 480, by: 4) {
                let x = reference[(base + i) % reference.count]
                dot += frame[i] * x
                power += x * x
            }
            let score = dot * dot / max(power, 0.00001)
            if score > best { best = score; position = base; gain = dot / max(power, 0.00001) }
        }
        guard best > energy * 0.05 else { return frame }
        return frame.indices.map { frame[$0] - gain * reference[(position + $0) % reference.count] }
    }

    mutating func push(_ input: UnsafeBufferPointer<Float>, rate: Double, at time: Double) -> [Data] {
        if let next, abs(time - next) > 0.003 { frame.removeAll(); weight = 0; sum = 0 }
        next = time + Double(input.count) / rate
        var packets: [Data] = []
        let step = rate / 24000
        for (i, sample) in input.enumerated() {
            var left = 1.0
            while left > 1e-9 {
                if frame.isEmpty && weight == 0 { start = time + Double(i) / rate }
                let take = min(left, step - weight)
                sum += Double(sample) * take
                left -= take
                weight += take
                if weight >= step - 1e-9 {
                    frame.append(Float(sum / step))
                    weight = 0
                    sum = 0
                    if frame.count == 480 {
                        let words = cleaned(at: Int(start * 24000)).map {
                            Int16(max(-32768, min(32767, $0 * 32768))).littleEndian
                        }
                        packets.append(words.withUnsafeBytes { Data($0) })
                        frame.removeAll(keepingCapacity: true)
                    }
                }
            }
        }
        return packets
    }
}
