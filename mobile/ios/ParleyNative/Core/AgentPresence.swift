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
