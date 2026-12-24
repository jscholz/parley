import Foundation

enum MeetingCaptureMode: String {
    case raw, voiceProcessed

    static func select(agentIncluded: Bool, voiceProcessingAvailable: Bool) -> Self {
        agentIncluded && voiceProcessingAvailable ? .voiceProcessed : .raw
    }
}

enum MeetingVoicePolicy {
    static let joinKey = "parley.meetingJoin"

    static func agentChoice(invited: Bool, speakMode: String) -> String {
        guard invited else { return "none" }
        return speakMode == "free" ? "free" : "addressed"
    }

    // An explicit pick is authoritative even if the local cache already
    // shows it. Excluding the agent preserves the server's preference.
    static func speakModeToWrite(for choice: String) -> String? {
        choice == "addressed" || choice == "free" ? choice : nil
    }

    // A choice made during the invitation wins over its earlier snapshot.
    static func inviteMode(server: String?, current: String, changed: Bool) -> String {
        changed ? current : (server ?? current)
    }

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
        active && (6...964).contains(packet.count) && packet.count.isMultiple(of: 2) && packet.prefix(4).reduce(UInt32(0)) { ($0 << 8) | UInt32($1) } == latest
    }
}

/// Continuous fractional box filter. Keep both the partial input interval
/// and the partial output packet across taps (including 44.1 kHz input).
typealias MeetingPCM = FramedPCM

struct FramedPCM {
    let sampleRate: Int

    init(sampleRate: Int = 24000) { self.sampleRate = sampleRate }

    mutating func flush() -> Data? {
        if weight > 0 { frame.append(Float(sum / weight)) }
        guard !frame.isEmpty else { return nil }
        frame += Array(repeating: 0, count: sampleRate / 50 - frame.count)
        weight = 0
        sum = 0
        return packet()
    }

    private mutating func packet() -> Data {
        let words = frame.map { Int16(max(-32768, min(32767, $0 * 32768))).littleEndian }
        frame.removeAll(keepingCapacity: true)
        return words.withUnsafeBytes { Data($0) }
    }

    private var weight = 0.0
    private var sum = 0.0
    private var frame: [Float] = []
    private(set) var packetEnd = 0.0
    private var next: Double?
    mutating func push(_ input: UnsafeBufferPointer<Float>, rate: Double, at time: Double) -> [Data] {
        if let next, abs(time - next) > 0.003 { frame.removeAll(); weight = 0; sum = 0 }
        next = time + Double(input.count) / rate
        var packets: [Data] = []
        let step = rate / Double(sampleRate)
        for (i, sample) in input.enumerated() {
            var left = 1.0
            while left > 1e-9 {
                let take = min(left, step - weight)
                sum += Double(sample) * take
                left -= take
                weight += take
                if weight >= step - 1e-9 {
                    frame.append(Float(sum / step))
                    weight = 0
                    sum = 0
                    if frame.count == sampleRate / 50 {
                        packetEnd = time + (Double(i + 1) - left) / rate
                        packets.append(packet())
                    }
                }
            }
        }
        return packets
    }
}

/// All relay announcements originate on the same serial recorder queue.
struct RelayOrder {
    private var latest = 0

    mutating func accept(_ epoch: Int) -> Bool {
        guard epoch > latest else { return false }
        latest = epoch
        return true
    }
}

struct MeetingRetry {
    private var attempts = 0

    mutating func delayMilliseconds(for failure: MeetingVoiceFailure) -> Int? {
        guard failure == .socket || failure == .timeout || failure == .server,
              attempts < 4 else { return nil }
        defer { attempts += 1 }
        return 500 << attempts
    }
}
