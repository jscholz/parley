import Foundation

struct CallMenuVisibility {
    let caret: Bool
    let privacy: Bool

    init(advanced: Bool, realtime: Bool, selection: CallStyle, offRecord: Bool) {
        privacy = offRecord || (advanced && realtime)
        caret = offRecord || advanced || selection == .realtime
    }
}

struct CallPrivacy: Equatable, Sendable {
    var keepAudio: Bool
    var offRecord: Bool

    init(prefs: [String: Any]) {
        let legacy = Self.legacyValue(in: prefs)
        keepAudio = prefs["callKeepAudio"] as? Bool ?? (legacy == "full")
        offRecord = prefs["callOffRecord"] as? Bool ?? (legacy == "off")
    }

    static func legacyValue(in prefs: [String: Any]) -> String? {
        guard prefs["callKeepAudio"] == nil, prefs["callOffRecord"] == nil else { return nil }
        return prefs["liveCallSave"] as? String
    }

    func afterLoadFailure() -> Self {
        CallPrivacy(prefs: ["callOffRecord": offRecord])
    }

    var save: LiveCallSave { offRecord ? .off : keepAudio ? .full : .text }
}

enum LiveCallSave: String, CaseIterable, Sendable {
    case full, text, off
}

extension ParleyAPI {
    func callPrivacy() async throws -> CallPrivacy {
        let values = try await prefs()
        let privacy = CallPrivacy(prefs: values)
        // Migrate only the effective choice. A partial write must never mask legacy off.
        switch CallPrivacy.legacyValue(in: values) {
        case "off": try? await setPref("callOffRecord", true)
        case "full": try? await setPref("callKeepAudio", true)
        case "text": try? await setPref("callKeepAudio", false)
        default: break
        }
        return privacy
    }
}

enum CallStyle: String, CaseIterable {
    case turnBased = "turn-based", realtime

    var label: String { self == .realtime ? "Realtime" : "Turn-based" }

    func resolved(in available: [Self]) -> Self {
        available.contains(self) ? self : available.first ?? self
    }
}

/// The original picker encoded two independent choices in a single string.
/// Save the transcription bit first so a new Turn-based choice never resets it on launch.
struct CallPreferences {
    var style: CallStyle?
    var transcription: Bool?

    init(defaults: UserDefaults = .standard) {
        let raw = defaults.string(forKey: "parley.callStyle")
        transcription = defaults.object(forKey: "parley.liveTranscription") as? Bool
        switch raw {
        case "streaming", "turn-based":
            style = .turnBased
            if transcription == nil { transcription = raw == "streaming" }
        case "duplex", "realtime": style = .realtime
        default: style = nil
        }
        save(defaults: defaults)
    }

    func save(defaults: UserDefaults = .standard) {
        if let transcription { defaults.set(transcription, forKey: "parley.liveTranscription") }
        if let style { defaults.set(style.rawValue, forKey: "parley.callStyle") }
    }
}

/// The two Turn-based transports still use different audio pipelines.
enum CallTransport {
    case batch, streaming, duplex

    func mode(serverVoice: Bool) -> String? {
        switch self {
        case .batch: nil
        case .streaming: serverVoice ? "talk" : "stream"
        case .duplex: "live"
        }
    }

    func offer(sdp: String, chatID: String, serverVoice: Bool, voice: String, keyterms: [String], save: LiveCallSave = .text) -> [String: Any]? {
        guard let mode = mode(serverVoice: serverVoice) else { return nil }
        // The call's audio session is voice-chat (CallSession.configureAudio): iOS cancels the speaker's echo
        // before the mic reaches us. The bridge must be told, or it asks the voice server to cancel an already
        // cancelled mic against a delayed reference, and the agent interrupts itself.
        if mode == "live" {
            return VoiceProtocol.offer(sdp: sdp, chat: chatID, keyterms: keyterms, save: save).object
        }
        var body: [String: Any] = ["type": "offer", "mode": mode, "sdp": sdp, "chat_id": chatID,
                                   "conv_name": NSNull(), "keyterms": keyterms, "echoCancelled": true]
        if mode == "talk", !voice.isEmpty { body["voice"] = voice }
        return body
    }
}

/// GET speech/effective. The native recorder sends completed turns to the batch transcriber.
struct CallCapabilities: Decodable {
    struct Transcription: Decodable {
        let capabilities: [String]
        init(from decoder: Decoder) throws {
            let fields = try decoder.singleValueContainer().decode([String: JSONValue].self)
            capabilities = fields["capabilities"]?.strings ?? []
        }
    }
    struct Live: Decodable { let configured: Bool }
    struct Voice: Decodable {
        let id: String?
        init(from decoder: Decoder) throws {
            let value = try decoder.singleValueContainer()
            id = (try? value.decode(String.self)) ?? (try? value.decode([String: JSONValue].self))?["id"]?.string
        }
    }
    struct Synthesis: Decodable {
        let provider: String
        let voices: [Voice]
        enum CodingKeys: String, CodingKey { case provider, voices }
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            provider = try c.decode(String.self, forKey: .provider)
            voices = (try? c.decode([Voice].self, forKey: .voices)) ?? []
        }
    }
    let tts: Synthesis?
    let stt: Transcription?
    let live: Live

    enum CodingKeys: String, CodingKey { case tts, stt, live }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        tts = try? c.decode(Synthesis.self, forKey: .tts)
        stt = try? c.decode(Transcription.self, forKey: .stt)
        live = (try? c.decode(Live.self, forKey: .live)) ?? Live(configured: false)
    }

    func voice(defaultVoice: String, choices: [String: String]) -> String {
        guard let tts else { return "" }
        if tts.provider == "deepgram_aura" { return defaultVoice }
        guard let id = choices[tts.provider], tts.voices.contains(where: { $0.id == id }) else { return "" }
        return id
    }

    static func styles(_ speech: Self?) -> [CallStyle] {
        guard let speech else { return [.turnBased] }
        let caps = speech.stt?.capabilities ?? []
        var styles = [CallStyle]()
        if caps.contains("batch") || caps.contains("live") { styles.append(.turnBased) }
        if speech.live.configured { styles.append(.realtime) }
        return styles
    }

    static func streams(_ speech: Self?, preferred: Bool) -> Bool {
        guard let speech else { return preferred }
        let caps = speech.stt?.capabilities ?? []
        return caps.contains("live") && (preferred || !caps.contains("batch"))
    }
}

/// A brief path change can recover without a new offer. A missing peer
/// cannot. Retry one lost signalling request before abandoning working media.
struct CallConnectivity {
    private(set) var deadline: Date?
    private var missedProbe = false

    mutating func disconnected(now: Date) {
        if deadline == nil { deadline = now.addingTimeInterval(12) }
    }

    mutating func connected() { deadline = nil }

    enum Probe: Equatable { case ok, retry, lost }
    mutating func keepalive(status: Int) -> Probe {
        if status == 404 { return .lost }
        if status == 0 {
            if missedProbe { return .lost }
            missedProbe = true
            return .retry
        }
        missedProbe = false
        return .ok
    }
}

/// Bridge VAD reports transitions, not probabilities. Require longer sustained
/// speech at lower sensitivity. Zero disables automatic interruption.
struct BargeGate {
    private var since: Date?

    mutating func speech(_ active: Bool, now: Date) {
        since = active ? (since ?? now) : nil
    }

    func shouldInterrupt(now: Date, sensitivity: Int) -> Bool {
        guard sensitivity > 0, let since else { return false }
        return now.timeIntervalSince(since) >= Double(max(0, 100 - sensitivity)) / 200
    }
}

extension ParleyAPI {
    func callCapabilities() async -> CallCapabilities? {
        let (data, status) = await raw("GET", "speech/effective", timeout: 4)
        guard status == 200 else { return nil }
        return try? JSONDecoder().decode(CallCapabilities.self, from: data)
    }
}

/// The data channel leads stored rows. WebRTC audio has no item timestamps.
struct CallSpeech {
    let id: Int
    let item: String
    let role: String
    let received: Date
    var key: String?
    var started: Date?
    var text = ""
    var visible = ""
    var final = false
    var interrupted = false
    var liveMetadata: LiveMetadata?
    var provisional: Bool { !interrupted && (!final || visible != text) }

    mutating func advance(_ now: Date, audible: Bool) {
        guard !interrupted else { return }
        guard role == "assistant" else { visible = text; return }
        if started == nil {
            if audible { started = now }
            else if now.timeIntervalSince(received) >= 0.75 { started = received.addingTimeInterval(0.75) }
        }
        guard let started else { return }
        let count = 1 + Int(max(0, now.timeIntervalSince(started)) / 0.375)
        let words = text.split(whereSeparator: { $0.isWhitespace })
        visible = count >= words.count ? text : String(text[..<words[count - 1].endIndex])
    }
}

struct LiveCallState {
    enum Link: String { case connecting, ready, reconnecting, failed, ended, error }
    /// `answering`: the hand-over's answer is about to be spoken (the bridge sends it once, before that reply's audio).
    enum Delegation: String { case started, finished, failed, answering }
    enum Speaker: String { case user, assistant }
    enum Recording: String { case pending, unknown, on, off }

    private(set) var link = Link.connecting
    private(set) var recording = Recording.pending
    private(set) var recordingDetail: String?
    private(set) var captureID: String?
    private(set) var asking = false
    /// The hand-over cue the events call for, set by `receive` (takeCue). docs/LIVE_VOICE.md §Call cues:
    /// `handover` for every hand-over started, `answer` before every spoken hand-over result, at most one per hand-over.
    /// The app no longer sounds it: the offer asks the bridge to render the cues into the call audio (`callCues: stream`).
    private(set) var cue: CallCue?
    private var asked = 0
    private var answered = 0
    private(set) var poorLink = false
    private(set) var lines: [CallSpeech] = []
    private var storedItems = Set<String>()
    var audible = false
    var speaking: Bool { lines.contains { $0.started != nil && $0.provisional } }

    mutating func confirm(_ rows: [MessageRow]) {
        for row in rows {
            guard let item = row.itemID else { continue }
            storedItems.insert(row.role + ":" + item)
            guard let index = lines.firstIndex(where: { $0.role == row.role && $0.item == item }) else { continue }
            lines[index].liveMetadata = row.liveMetadata
            lines[index].key = row.parleyID
            lines[index].text = row.content
            lines[index].final = true
            if row.role == "user" { lines[index].visible = row.content }
            if row.interrupted == true { lines[index].interrupted = true }
        }
    }

    func overlay(_ items: inout [TranscriptItem]) {
        for line in lines {
            var message = Message(id: line.id, key: line.key, text: line.visible, date: line.received,
                                  pending: line.provisional, interrupted: line.interrupted, liveMetadata: line.liveMetadata)
            let index = items.firstIndex {
                if case .spoken(let m, _) = $0 { return line.key != nil && m.key == line.key }
                return false
            }
            if let index, case .spoken(let stored, _) = items[index] {
                message.verdict = stored.verdict
                items.remove(at: index)
            }
            guard !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            let position = index ?? items.firstIndex { ($0.displayDate ?? .distantPast) > line.received } ?? items.endIndex
            items.insert(.spoken(message, role: line.role), at: position)
        }
        TranscriptItem.placeHandovers(&items, full: Dictionary(uniqueKeysWithValues: lines.map { ($0.id, $0.text) }))
    }
    private(set) var note: String?

    private var noteUntil: Date?
    private var recordingDeadline: Date?
    private(set) var idleDeadline: Date?
    static let keepalive = VoiceProtocol.keepalive

    mutating func clearIdleWarning() { idleDeadline = nil }

    mutating func showNote(_ text: String, now: Date = Date()) {
        note = text
        noteUntil = now.addingTimeInterval(8)
    }

    mutating func tick(_ now: Date) {
        for i in lines.indices where lines[i].provisional && lines[i].role == "assistant" {
            lines[i].advance(now, audible: audible)
        }
        if let noteUntil, now >= noteUntil { note = nil; self.noteUntil = nil }
        if recording == .pending, let recordingDeadline, now >= recordingDeadline { recording = .unknown }
    }

    let save: LiveCallSave

    init(save: LiveCallSave = .text) { self.save = save }

    var recordingLabel: String {
        if save == .off { return "Off the record" }
        if save == .text && (recording == .pending || recording == .on) { return "Text only" }
        return switch recording {
        case .pending: "Starting recording…"
        case .unknown: "Recording status unknown"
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

    /// The cue the last events asked for, once.
    mutating func takeCue() -> CallCue? {
        defer { cue = nil }
        return cue
    }

    /// Returns a reason to end the call for a terminal bridge state.
    mutating func receive(_ data: Data, now: Date = Date()) -> String? {
        guard let event = try? VoiceProtocol.decode(data, transport: .dc, policy: .receiving) else { return nil }
        return receive(event, now: now)
    }

    mutating func receive(_ event: VoiceProtocol, now: Date = Date()) -> String? {
        let state = event.state ?? ""
        let detail = event.detail.flatMap { $0.isEmpty ? nil : $0 }
        switch event.kind {
        case .state, .listening:
            guard let next = Link(rawValue: event.kind == .listening ? "ready" : state) else { return nil }
            if next == .error { showNote(detail ?? "Live voice error", now: now); return nil }
            link = next
            if next == .ready, recordingDeadline == nil { recordingDeadline = now.addingTimeInterval(15) }
            if next == .failed { return agentRoleLabel() + " unavailable: " + (detail ?? "server not reachable") }
            if next == .ended {
                switch detail {
                case "idle": return "Call ended because nobody spoke for a while."
                case "max_seconds": return "Call ended at the live voice server’s time limit."
                default: return detail.map { "Call ended: " + $0 } ?? "Call ended."
                }
            }
            if next == .reconnecting { asking = false; note = nil; interrupt(); clearIdleWarning() }
        case .warning:
            let left = event.secondsLeft ?? 60
            idleDeadline = now.addingTimeInterval(left > 0 && left.isFinite ? left : 60)
        case .cleared: clearIdleWarning()
        case .delegation:
            guard let step = Delegation(rawValue: state) else { return nil }
            // `answering` says nothing about whether another hand-over is out.
            if step != .answering { asking = step == .started }
            if step == .started { asked += 1; cue = .handover }
            if step == .answering, answered < asked { answered += 1; cue = .answer }
            if step == .failed { showNote(detail ?? "The agent did not answer.", now: now) }
        case .transcript:
            guard save != .off else { return nil }
            guard let role = Speaker(rawValue: event.role ?? ""),
                  let text = event.text, let final = event.isFinal else { return nil }
            guard let id = event.itemID, !id.isEmpty, !text.isEmpty else { return nil }
            let index = lines.firstIndex { $0.item == id && $0.role == role.rawValue } ?? lines.count
            if index == lines.count {
                guard !storedItems.contains(role.rawValue + ":" + id) else { return nil }
                lines.append(CallSpeech(id: Int.max - 1000 - index, item: id, role: role.rawValue, received: now))
            }
            lines[index].liveMetadata = event.metadata
            if event.interrupted { lines[index].interrupted = true }
            guard !lines[index].final, !lines[index].interrupted else { return nil }
            lines[index].text = text
            lines[index].final = final
            lines[index].advance(now, audible: audible)
        case .interrupted: interrupt()
        case .recording:
            captureID = event.captureID.flatMap { $0.isEmpty ? nil : $0 }
            recording = state == "on" || (state != "off" && captureID != nil) ? .on : .off
            recordingDetail = detail
        case .quality: poorLink = state == "degraded"
        case .camera where state == "dropped":
            showNote("The agent skipped some camera snapshots.", now: now)
        default: break
        }
        return nil
    }

    mutating func endSpeech() {
        interrupt()
        lines.removeAll { $0.key == nil }
    }

    mutating func interrupt() {
        for i in lines.indices where lines[i].role == "assistant" && lines[i].provisional {
            lines[i].interrupted = true
        }
    }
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

enum LiveAgentProfile {
    static let changed = Notification.Name("parley.agentProfile")

    static func fields(_ prefs: [String: Any]) -> [String: Any] {
        ["agentLabel": prefs["agentName"] as? String ?? "",
         "meetingAgentSpeak": prefs["meetingAgentSpeak"] as? String ?? "addressed",
         "agentAliases": prefs["agentAliases"] as? [String] ?? [],
         "agentAbout": prefs["agentAbout"] as? String ?? ""]
    }

    // VERIFY-COMPILE: Check MainActor notification delivery under strict concurrency.
    @MainActor static func observe(_ send: @escaping @MainActor (VoiceProtocol) -> Void) -> Task<Void, Never> {
        Task {
            for await event in NotificationCenter.default.notifications(named: changed) {
                guard !Task.isCancelled, let fields = event.object as? [String: Any] else { return }
                send(.profile(fields))
            }
        }
    }
}
