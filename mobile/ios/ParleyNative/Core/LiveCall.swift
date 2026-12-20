import Foundation

enum CallStyle: String, CaseIterable {
    case turnBased = "turn-based", streaming, duplex

    var label: String {
        switch self {
        case .turnBased: "Turn-based"
        case .streaming: "Streaming"
        case .duplex: "Duplex"
        }
    }

    func mode(serverVoice: Bool) -> String? {
        switch self {
        case .turnBased: nil
        case .streaming: serverVoice ? "talk" : "stream"
        case .duplex: "live"
        }
    }

    func offer(sdp: String, chatID: String, serverVoice: Bool, voice: String, keyterms: [String]) -> [String: Any]? {
        guard let mode = mode(serverVoice: serverVoice) else { return nil }
        var body: [String: Any] = ["type": "offer", "mode": mode, "sdp": sdp, "chat_id": chatID,
                                   "conv_name": NSNull(), "keyterms": keyterms]
        if mode == "talk", !voice.isEmpty { body["voice"] = voice }
        return body
    }

    static func legacy(_ prefs: [String: Any]) -> Self {
        if prefs["liveVoice"] as? Bool == true { return .duplex }
        return prefs["realtime"] as? Bool == false ? .turnBased : .streaming
    }

    func resolved(in available: [Self]) -> Self {
        if available.contains(self) { return self }
        return [Self.streaming, .turnBased, .duplex].first(where: available.contains) ?? self
    }
}

/// GET speech/effective. The native recorder sends completed turns to the batch transcriber.
struct CallCapabilities: Decodable {
    struct Transcription: Decodable { let capabilities: [String] }
    struct Live: Decodable { let configured: Bool }
    struct Voice: Decodable { let id: String }
    struct Synthesis: Decodable { let provider: String; let voices: [Voice]? }
    let tts: Synthesis?
    let stt: Transcription?
    let live: Live

    func voice(defaultVoice: String, choices: [String: String]) -> String {
        guard let tts else { return "" }
        if tts.provider == "deepgram_aura" { return defaultVoice }
        guard let id = choices[tts.provider], tts.voices?.contains(where: { $0.id == id }) == true else { return "" }
        return id
    }

    static func styles(_ speech: Self?) -> [CallStyle] {
        guard let speech else { return [.turnBased, .streaming] }
        let caps = speech.stt?.capabilities ?? []
        var styles = [CallStyle]()
        if caps.contains("batch") { styles.append(.turnBased) }
        if caps.contains("live") { styles.append(.streaming) }
        if speech.live.configured { styles.append(.duplex) }
        return styles
    }
}

extension ParleyAPI {
    func callCapabilities() async -> CallCapabilities? {
        let (data, status) = await raw("GET", "speech/effective", timeout: 4)
        guard status == 200 else { return nil }
        return try? JSONDecoder().decode(CallCapabilities.self, from: data)
    }
}

/// The bridge sends cumulative captions. Only live_rows (on the chat stream) creates chat messages.
struct LiveCallState {
    enum Link: String { case connecting, ready, reconnecting, failed, error }
    enum Delegation: String { case started, finished, failed }
    enum Speaker: String { case user, assistant }
    enum Recording: String { case pending, on, off }

    private(set) var link = Link.connecting
    private(set) var recording = Recording.pending
    private(set) var recordingDetail: String?
    private(set) var captureID: String?
    private(set) var asking = false
    private(set) var poorLink = false
    private(set) var caption = ""
    private var item: String?
    private var speaker: Speaker?
    private(set) var note: String?

    var recordingLabel: String {
        switch recording {
        case .pending: "Starting recording…"
        case .on: "Recording"
        case .off: recordingDetail.map { "Not recording: " + $0 } ?? "Not recording"
        }
    }

    static func offerError(_ status: Int, detail: String?) -> String {
        switch status {
        case 503: "The live voice server is busy. Try again shortly."
        case 501: "Live voice isn't configured on this server."
        default: detail ?? "The live voice server can't be reached."
        }
    }

    /// Returns a reason to end the call only for a terminal bridge failure.
    mutating func receive(_ data: Data) -> String? {
        guard let event = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let type = event["type"] as? String else { return nil }
        let state = event["state"] as? String ?? ""
        let detail = (event["detail"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        switch type {
        case "live-state", "listening":
            guard let next = Link(rawValue: type == "listening" ? "ready" : state) else { return nil }
            if next == .error { note = detail ?? "Live voice error"; return nil }
            link = next
            note = nil
            if next == .failed { return detail ?? Self.offerError(0, detail: nil) }
            if next == .reconnecting { asking = false; clearCaption() }
        case "live-delegation":
            guard let step = Delegation(rawValue: state) else { return nil }
            asking = step == .started
            note = step == .failed ? (detail ?? "Your agent did not answer.") : nil
        case "live-transcript":
            guard let role = Speaker(rawValue: event["role"] as? String ?? ""),
                  let text = event["text"] as? String, let final = event["is_final"] as? Bool else { return nil }
            let id = event["item_id"] as? String
            if final || event["interrupted"] as? Bool == true {
                // A late final must not erase a newer line.
                if item == id && speaker == role { clearCaption() }
            } else {
                speaker = role
                item = id
                caption = (role == .user ? "You: " : "Voice: ") + text
            }
        case "live-interrupted":
            if speaker == .assistant { clearCaption() }
        case "live-recording":
            guard let value = Recording(rawValue: state) else { return nil }
            recording = value
            recordingDetail = detail
            captureID = event["capture_id"] as? String
        case "link-quality": poorLink = state == "degraded"
        case "live-camera" where state == "dropped":
            note = "The voice skipped some snapshots. They are still recorded."
        default: break
        }
        return nil
    }

    private mutating func clearCaption() { item = nil; speaker = nil; caption = "" }
}

/// Same clock as the recorder's RMS bars. Never submit an empty room on a timer.
struct RecordedTurn {
    private var lastSpeech: Date?
    var hasSpeech: Bool { lastSpeech != nil }
    mutating func sample(_ level: Double, at date: Date, silence: Double) -> Bool {
        if level >= 0.1 { lastSpeech = date }
        guard silence > 0, let lastSpeech else { return false }
        return date.timeIntervalSince(lastSpeech) >= silence
    }
}

/// One spoken reply per submitted recording. Some backends send a final with no text
/// after streaming the entire answer in cumulative reply_delta messages.
struct RecordedReply {
    private var waiting = false
    private var latest = ""

    mutating func expect() { waiting = true; latest = "" }

    mutating func receive(_ event: Envelope, chatID: String) -> String? {
        guard waiting, !event.isReplay, event.chatID == chatID else { return nil }
        switch event.type {
        case "reply_delta", "reply_final":
            if let text = event.text, !text.isEmpty { latest = text }
            guard event.type == "reply_final", !latest.isEmpty else { return nil }
            waiting = false
            return latest
        case "turn_end", "error": waiting = false
        default: break
        }
        return nil
    }
}
