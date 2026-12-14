import Foundation

/// What the audio bridge says over a call's data channel.
enum CallEvent: Equatable {
    /// What the user is saying: partial while they speak, final when the transcriber closes a phrase.
    case userTranscript(text: String, final: Bool)
    /// The agent's reply has text being spoken.
    case assistantSpeaking
    case assistantDone
    /// The bridge is listening to the microphone again: the user's turn.
    case listening
    case ttsPlaying(Bool)
    /// The bridge hears a voice while the agent is speaking.
    case speechActive(Bool)
    case bargeVAD(available: Bool)
    case linkQuality(degraded: Bool)
    case transcriberDown, transcriberUp
    case unknown

    static func parse(_ data: Data) -> CallEvent {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let type = object["type"] as? String else { return .unknown }
        switch type {
        case "transcript":
            let text = object["text"] as? String ?? ""
            let final = object["is_final"] as? Bool ?? false
            if object["role"] as? String == "assistant" { return final ? .assistantDone : .assistantSpeaking }
            return .userTranscript(text: text, final: final)
        case "listening": return .listening
        case "tts-playing": return .ttsPlaying(object["active"] as? Bool ?? false)
        case "speech-active": return .speechActive(object["active"] as? Bool ?? false)
        case "barge-vad": return .bargeVAD(available: object["available"] as? Bool ?? false)
        case "link-quality": return .linkQuality(degraded: object["state"] as? String == "degraded")
        case "stt-down": return .transcriberDown
        case "stt-up": return .transcriberUp
        default: return .unknown
        }
    }
}

/// What the app says to the bridge.
enum CallCommand {
    static func dispatch(_ text: String, messageID: String) -> Data {
        (try? JSONSerialization.data(withJSONObject: ["type": "dispatch", "text": text, "user_message_id": messageID])) ?? Data()
    }
    static let barge = Data(#"{"type":"barge"}"#.utf8)
    static let bargeQuery = Data(#"{"type":"barge-vad-query"}"#.utf8)
}

/// The user's turn in a call: the phrases heard so far, and when it is over. Deciding that is the app's job, not
/// the bridge's: the turn is sent when the user says the send word ("over") or has been quiet for long enough.
struct CallTurn: Equatable {
    private(set) var text = ""
    /// What is being said right now, not yet final.
    private(set) var partial = ""
    private(set) var lastHeard: Date?

    var isEmpty: Bool { text.isEmpty }
    /// Everything said this turn, for display.
    var shown: String { [text, partial].filter { !$0.isEmpty }.joined(separator: " ") }

    mutating func hear(_ phrase: String, final: Bool, now: Date) {
        let phrase = phrase.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !phrase.isEmpty else {
            if final { partial = "" }
            return
        }
        lastHeard = now
        if final {
            text = text.isEmpty ? phrase : text + " " + phrase
            partial = ""
        } else {
            partial = phrase
        }
    }

    /// The turn's text with the send word removed, if the turn ends with it ("…and that's all, over.").
    func endingWith(sendWord: String) -> String? {
        let word = sendWord.trimmingCharacters(in: .whitespaces)
        guard !word.isEmpty, partial.isEmpty,
              let regex = try? NSRegularExpression(pattern: "^(.*?)\\s*\\b" + NSRegularExpression.escapedPattern(for: word) + "\\b[\\s.,!?]*$",
                                                   options: [.caseInsensitive, .dotMatchesLineSeparators]),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let body = Range(match.range(at: 1), in: text) else { return nil }
        return String(text[body]).trimmingCharacters(in: CharacterSet(charactersIn: " ,"))
    }

    /// The turn's text if the user has said something and then been quiet for `seconds` (0 turns this off).
    func afterSilence(of seconds: Double, now: Date) -> String? {
        guard seconds > 0, !text.isEmpty, partial.isEmpty, let lastHeard, now.timeIntervalSince(lastHeard) >= seconds else { return nil }
        return text
    }

    mutating func clear() { self = CallTurn() }
}

extension ParleyAPI {
    /// The synced settings a call uses: the send word, how long a silence ends the turn, and how long to wait after
    /// the send word in case the user carries on speaking.
    func callSettings() async -> (sendWord: String, silence: Double, sendDelay: Double) {
        let (data, status) = await raw("GET", "prefs")
        guard (200..<300).contains(status),
              let settings = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["settings"] as? [String: Any] else { return ("over", 30, 0) }
        let word = (settings["commitPhrase"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "over"
        let silence = (settings["silenceSec"] as? Double) ?? (settings["silenceSec"] as? String).flatMap(Double.init) ?? 30
        let delay = (settings["commitDelaySec"] as? Double) ?? (settings["commitDelaySec"] as? String).flatMap(Double.init) ?? 0
        return (word, silence, delay)
    }
}
