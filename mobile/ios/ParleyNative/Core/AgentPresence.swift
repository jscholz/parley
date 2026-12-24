import Foundation

/// Both transports report link health separately from speech and delegation.
enum AgentPresenceState: Equatable {
    case connecting, listening, speaking, working, muted, reconnecting, failed

    enum Source { case call, meeting }

    static func resolve(_ source: Source, connected: Bool, reconnecting: Bool, failed: Bool,
                        speaking: Bool, working: Bool, muted: Bool) -> Self {
        if failed { return .failed }
        if reconnecting { return .reconnecting }
        if !connected { return .connecting }
        // Meeting mute silences the agent. Call mute only silences our mic.
        if source == .meeting && muted { return .muted }
        if working { return .working }
        if speaking { return .speaking }
        return muted ? .muted : .listening
    }

    var label: String {
        switch self {
        case .connecting: return "Connecting…"
        case .listening: return "Listening"
        case .speaking: return "Agent speaking"
        case .working: return "Agent working"
        case .muted: return "Muted"
        case .reconnecting: return "Reconnecting…"
        case .failed: return "Connection failed"
        }
    }
}

extension LiveCallState {
    func presence(muted: Bool, recovering: Bool) -> AgentPresenceState {
        AgentPresenceState.resolve(.call, connected: link == .ready,
                                   reconnecting: recovering || link == .reconnecting, failed: link == .failed,
                                   speaking: speaking || audible, working: asking, muted: muted)
    }

    var recordingAudio: Bool { save == .full && recording == .on }
}

enum PresenceWaveform {
    // WebRTC reports linear levels. Gate quiet room noise and give normal
    // speech headroom without requiring peaks near digital full scale.
    static func smooth(_ previous: Double, sample: Double, elapsed: Double) -> Double {
        let target = sqrt(min(1, max(0, (sample - 0.006) / 0.25)))
        let duration = target > previous ? 0.06 : 0.25
        return previous + (target - previous) * (1 - exp(-elapsed / duration))
    }

    // Inputs are smoothed, normalized levels. A nil level preserves the
    // original time-driven wave for transports without metering.
    static func heights(state: AgentPresenceState, micLevel: Double?, agentLevel: Double?,
                        reducedMotion: Bool, count: Int, time: Double = 0) -> [Double] {
        guard count > 0 else { return [] }
        let input = state == .listening ? micLevel : agentLevel
        let still = reducedMotion || state == .muted || state == .failed
        let center = Double(count - 1) / 2
        return (0..<count).map { index in
            let envelope = 1 - abs(Double(index) - center) / (center + 2)
            let phase = (still ? 0 : time) * (state == .speaking ? 9 : 4) + Double(index) * 0.8
            let wave = 0.6 + 0.4 * sin(phase)
            switch state {
            case .listening, .speaking:
                guard let input else {
                    return 7 + (state == .speaking ? 52 : 30) * envelope * wave
                }
                let level = reducedMotion ? (input * 5).rounded() / 5 : input
                let amplitude = state == .speaking ? 52.0 : 44.0
                let profile = reducedMotion ? 0.85 : 0.7 + 0.3 * wave
                return 7 + envelope * (3 * wave + amplitude * level * profile)
            default:
                return 7 + 16 * envelope * wave
            }
        }
    }
}
