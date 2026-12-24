enum AudioUse: CaseIterable {
    case none, call, dictation, meeting, readAloud, diagnostic

    func refusal(for request: Self, headphones: Bool = false) -> String? {
        switch self {
        case .none: return nil
        case .diagnostic: return "Stop the echo test first."
        case .call: return "End the call first."
        case .dictation: return "Finish dictation first."
        case .readAloud: return "Stop reading aloud first."
        case .meeting:
            if request == .readAloud {
                return headphones ? nil : "Connect wired headphones to read aloud during a meeting."
            }
            return "A meeting is being recorded. Stop it first."
        }
    }
}
