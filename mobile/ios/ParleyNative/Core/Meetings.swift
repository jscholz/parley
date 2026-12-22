import Foundation

/// One recorded meeting as the server lists it.
struct Capture: Decodable, Identifiable, Hashable {
    let id: String
    var title: String
    var kind: String?
    var linkedChat: String?
    var status: String
    var startedAt: Double?
    var endedAt: Double?
    var durationMs: Double?
    var textOnly: Bool?
    var segmentCount: Int?
    /// The meeting's card in its chat.
    var artifactID: String?

    enum CodingKeys: String, CodingKey {
        case id, title, status, kind
        case textOnly = "text_only"
        case artifactID = "artifact_id"
        case linkedChat = "linked_chat", startedAt = "started_at", endedAt = "ended_at", durationMs = "duration_ms", segmentCount = "segment_count"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = (try? c.decode(String.self, forKey: .title)) ?? "Meeting"
        kind = try? c.decode(String.self, forKey: .kind)
        linkedChat = try? c.decode(String.self, forKey: .linkedChat)
        status = (try? c.decode(String.self, forKey: .status)) ?? ""
        startedAt = try? c.decode(Double.self, forKey: .startedAt)
        endedAt = try? c.decode(Double.self, forKey: .endedAt)
        textOnly = try? c.decode(Bool.self, forKey: .textOnly)
        durationMs = try? c.decode(Double.self, forKey: .durationMs)
        segmentCount = try? c.decode(Int.self, forKey: .segmentCount)
        artifactID = try? c.decode(String.self, forKey: .artifactID)
    }

    var started: Date? { startedAt.map { Date(timeIntervalSince1970: $0 / 1000) } }
    var isLive: Bool { status == "recording" || status == "pending" }
    var failed: Bool { status == "failed" }
}

/// A meeting this device started, and how far the server has been told about it. Kept on disk, so a recording
/// made with no connection (or cut off by the app being closed) is still registered, uploaded and finished later.
struct LedgerEntry: Codable, Equatable, Identifiable {
    let id: String
    var title: String
    var linkedChat: String
    var mintedSession: Bool
    var createdAt: Double
    var registered = false
    var activated = false
    var stopRequested = false
    var marks: [Int64]? // absent on older ledgers
}

/// The rules for telling the server about a meeting, apart from any networking: the same order and the same
/// reading of status codes as the web recorder's uploader (create → activate → audio → stop once all audio is in).
enum MeetingLedger {
    enum Step: Equatable { case register, activate, mark(Int64), stop, wait }
    enum Outcome: Equatable { case advance, retry, terminal(String) }

    /// `cap_<ms>_<6 hex>`: the server's own id shape, so it adopts the id as given.
    static func mintCaptureID(now: Date = Date(), random: [UInt8] = (0..<3).map { _ in UInt8.random(in: 0...255) }) -> String {
        "cap_\(Int64(now.timeIntervalSince1970 * 1000))_" + random.prefix(3).map { String(format: "%02x", $0) }.joined()
    }

    static func mintChatID() -> String { "parley:" + UUID().uuidString.lowercased() }

    static func defaultTitle(now: Date = Date()) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyy-MM-dd"
        return "Meeting " + f.string(from: now)
    }

    /// What to do next for one meeting. `recording`: this is the meeting being recorded right now.
    /// `pendingSegments`: sealed audio files of it still on this device.
    static func nextStep(_ entry: LedgerEntry, recording: Bool, pendingSegments: Int) -> Step {
        if !entry.registered { return .register }
        if !entry.activated { return .activate }
        if let time = entry.marks?.first { return .mark(time) }
        if entry.stopRequested, !recording, pendingSegments == 0 { return .stop }
        return .wait
    }

    // VERIFY-COMPILE: shared by ledger commands and both URLSession upload lanes.
    private static func classify(_ status: Int) -> Outcome {
        if (200..<300).contains(status) { return .advance }
        if [0, 401, 403, 408, 425, 429].contains(status) || status >= 500 { return .retry }
        return .terminal("HTTP \(status)")
    }

    static func outcome(of step: Step, status: Int) -> Outcome {
        if step == .wait || (step == .register && status == 409) { return .retry }
        return classify(status)
    }

    enum SegmentOutcome: Equatable { case ack, retry, rehash, park(String) }

    static func segmentOutcome(status: Int, body: Data?, rehashes: Int) -> SegmentOutcome {
        struct Refusal: Decodable { let code: String }
        if status == 409 {
            let code = body.flatMap { try? JSONDecoder().decode(Refusal.self, from: $0) }?.code
            if code == "sha_mismatch", rehashes < 3 { return .rehash }
            return .park(code ?? "unknown_conflict")
        }
        if status == 404 { return .retry } // registration still pending
        switch classify(status) {
        case .advance: return .ack
        case .retry: return .retry
        case .terminal(let reason): return .park(reason)
        }
    }

    static func load(from url: URL) -> [LedgerEntry] {
        (try? JSONDecoder().decode([LedgerEntry].self, from: Data(contentsOf: url))) ?? []
    }

    static func save(_ entries: [LedgerEntry], to url: URL) {
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? JSONEncoder().encode(entries).write(to: url, options: .atomic)
    }
}

extension ParleyAPI {
    /// Recorded meetings, newest first.
    func captures() async throws -> [Capture] {
        struct List: Decodable { let captures: [Capture] }
        let (data, status) = await raw("GET", "captures")
        guard (200..<300).contains(status) else { throw APIError.badStatus(status) }
        return try JSONDecoder().decode(List.self, from: data).captures.filter { $0.kind != "live-call" }.sorted { ($0.startedAt ?? 0) > ($1.startedAt ?? 0) }
    }

    /// A meeting's transcript as Markdown; nil when there is none yet.
    func captureTranscript(_ id: String) async throws -> String? {
        let (data, status) = await raw("GET", "captures/\(id)/transcript")
        if status == 404 { return nil }
        guard (200..<300).contains(status) else { throw APIError.badStatus(status) }
        let object = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        return (object?["content"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    }

    /// One step of a meeting's life on the server. Returns the HTTP status (0 when the server was not reached).
    func captureStep(_ step: MeetingLedger.Step, entry: LedgerEntry, diarize: Bool = MeetingDefaults.diarize) async -> Int {
        let headers = ["x-parley-client": "native-recorder"]
        switch step {
        case .register:
            return await raw("POST", "captures", json: [
                "id": entry.id, "title": entry.title, "linked_chat": entry.linkedChat,
                "minted_session": entry.mintedSession, "diarize": diarize, "auto_ingest": MeetingDefaults.autoIngest,
            ], headers: headers).status
        case .activate: return await raw("POST", "captures/\(entry.id)/activate", headers: headers).status
        case .mark(let time): return await raw("POST", "captures/\(entry.id)/marks", json: ["t_ms": time], headers: headers).status
        case .stop: return await raw("POST", "captures/\(entry.id)/stop", headers: headers).status
        case .wait: return 0
        }
    }

    /// Rename a meeting and its chat.
    func renameCapture(_ id: String, title: String) async throws {
        let (_, status) = await raw("PATCH", "captures/\(id)", json: ["title": title, "rename_session": true])
        guard (200..<300).contains(status) else { throw APIError.badStatus(status) }
    }

    func renameSpeaker(_ capture: String, speaker: String, name: String) async throws {
        let (_, status) = await raw("PATCH", "captures/\(capture)", json: ["speaker_names": [speaker: name]])
        guard (200..<300).contains(status) else { throw APIError.badStatus(status) }
    }

    func meetingStart(_ id: String) async -> Date? {
        struct Response: Decodable { let capture: Capture }
        let result = await raw("GET", "captures/\(id)")
        return try? JSONDecoder().decode(Response.self, from: result.data).capture.started
    }

    func captureAbortStart(_ id: String, reason: String) async {
        _ = await raw("POST", "captures/\(id)/abort-start", json: ["reason": reason], headers: ["x-parley-client": "native-recorder"])
    }

    func captureDiscard(_ id: String, reason: String = "user_discard_native") async -> Bool {
        let status = await raw("POST", "captures/\(id)/discard", json: ["reason": reason], headers: ["x-parley-client": "native-recorder"]).status
        return (200..<300).contains(status)
    }

    func captureHealth(_ id: String, snapshot: [String: Any]) async {
        _ = await raw("POST", "captures/\(id)/health", json: snapshot, headers: ["x-parley-client": "native-recorder"])
    }
}

/// Settings › Meetings, kept on this phone (per device, as on the web): defaults for the next recording.
enum MeetingDefaults {
    static let diarizeKey = "captureDiarize"
    static let autoIngestKey = "captureAutoIngest"
    static var diarize: Bool { UserDefaults.standard.object(forKey: diarizeKey) as? Bool ?? true }
    static var autoIngest: Bool { UserDefaults.standard.object(forKey: autoIngestKey) as? Bool ?? true }
}

/// NativeRecorder dates each segment from its original start, including gaps.
enum MeetingClock {
    static func milliseconds(since start: Date, at date: Date) -> Int64 {
        max(0, Int64(date.timeIntervalSince1970 * 1000) - Int64(start.timeIntervalSince1970 * 1000))
    }
}

/// One in-flight head counts against the budget. Retry on the next tick, even
/// when there's no room for that tick's image. Audio never waits for this FIFO.
struct MeetingFrames {
    struct Frame {
        let jpeg: Data
        let milliseconds: Int64
    }

    private let limit: Int
    private var queue: [Frame] = []
    private(set) var bytes = 0
    var first: Frame? { queue.first }

    init(limit: Int = 8 * 1024 * 1024) { self.limit = limit }

    mutating func append(_ jpeg: Data, milliseconds: Int64) {
        guard !jpeg.isEmpty, jpeg.count <= limit - bytes else { return }
        queue.append(Frame(jpeg: jpeg, milliseconds: milliseconds))
        bytes += jpeg.count
    }

    mutating func complete(status: Int) -> Bool {
        guard !queue.isEmpty, (200..<300).contains(status) || [400, 409, 413, 415].contains(status) else { return false }
        bytes -= queue.removeFirst().jpeg.count
        return true
    }
}

extension ParleyAPI {
    func uploadMeetingFrame(_ frame: MeetingFrames.Frame, capture: String) async -> Int {
        let query = [URLQueryItem(name: "t_ms", value: String(frame.milliseconds))]
        var request = URLRequest(url: endpoint("captures/\(capture)/frames", query: query))
        request.httpMethod = "POST"
        request.setValue("image/jpeg", forHTTPHeaderField: "Content-Type")
        request.timeoutInterval = 10
        request.httpBody = frame.jpeg
        let result = try? await session.data(for: request)
        return (result?.1 as? HTTPURLResponse)?.statusCode ?? 0
    }
}
