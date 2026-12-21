import Foundation

extension MessageRow {
    var spoken: Bool {
        (kind == "live" || origin == "live") && (role == "assistant" || role == "user")
    }

    /// Stored rows can share a millisecond id. Keep that cursor for paging, but use the line's
    /// parley_id (the capture id for cards) when a page replaces SSE.
    var displayID: Int {
        guard spoken || artifact?.isCall == true else { return id }
        guard let key = artifact?.captureID ?? parleyID else { return id }
        return Int.min / 2 + key.hashValue % (Int.max / 4)
    }
}

struct SpokenLine: Decodable {
    let row: MessageRow?

    init(from decoder: Decoder) throws {
        let fields = try? decoder.singleValueContainer().decode([String: JSONValue].self)
        guard let key = fields?["parley_id"]?.string, !key.isEmpty,
              let role = fields?["role"]?.string, role == "user" || role == "assistant",
              let text = fields?["content"]?.string else { row = nil; return }
        let time = fields?["created_at"]?.number ?? Date().timeIntervalSince1970
        guard let ms = Int(exactly: (time * 1000).rounded()) else { row = nil; return }
        var line = MessageRow(id: ms, role: role, content: text, timestamp: time, parleyID: key)
        line.kind = "live"
        line.origin = "live"
        row = line
    }
}

extension TranscriptMerge {
    /// Insert late finals by time without reordering ordinary rows or merging equal text.
    static func insertSpoken(_ incoming: [MessageRow], into rows: inout [MessageRow]) {
        var known = Set(rows.compactMap(\.parleyID))
        for row in incoming where row.spoken {
            guard let key = row.parleyID, known.insert(key).inserted, let date = row.date else { continue }
            let at = rows.firstIndex { ($0.date ?? .distantPast) > date } ?? rows.endIndex
            rows.insert(row, at: at)
        }
    }
}

extension MessageRow.Artifact {
    var isCall: Bool { captureKind == "live-call" }

    var callSubtitle: String {
        if live { return "Live call · recording…" }
        var parts = ["Live call"]
        if let durationMS, durationMS > 0, let seconds = Int(exactly: (durationMS / 1000).rounded()) {
            let minutes = seconds / 60
            parts.append(minutes >= 60
                ? String(format: "%d:%02d:%02d", minutes / 60, minutes % 60, seconds % 60)
                : String(format: "%d:%02d", minutes, seconds % 60))
        }
        if let video { parts.append(video ? "with video" : "audio only") }
        return parts.joined(separator: " · ")
    }
}

/// Capture time in milliseconds, on the stitched audio's clock.
struct FrameTimeline: Decodable {
    let times: [Int]

    init(from decoder: Decoder) throws {
        struct Frame: Decodable {
            let time: Int?
            init(from decoder: Decoder) throws {
                let fields = try? decoder.singleValueContainer().decode([String: JSONValue].self)
                time = fields?["t_ms"]?.number.flatMap(Int.init(exactly:))
            }
        }
        struct List: Decodable { let frames: [Frame]? }
        let list = try? List(from: decoder)
        times = (list?.frames ?? []).compactMap(\.time).filter { $0 >= 0 }.sorted()
    }

    func sliderIndex(_ value: Double) -> Int? {
        guard !times.isEmpty, value.isFinite else { return nil }
        return Int(min(max(0, value.rounded()), Double(times.count - 1)))
    }

    func index(at seconds: Double) -> Int? {
        guard !times.isEmpty else { return nil }
        var low = 0
        var high = times.count
        while low < high {
            let mid = (low + high) / 2
            if Double(times[mid]) <= seconds * 1000 { low = mid + 1 } else { high = mid }
        }
        return max(0, low - 1)
    }
}

extension TranscriptMerge {
    static func updateCallCard(key: String, capture: [String: JSONValue], cause: String?, rows: inout [MessageRow]) {
        guard let id = capture["id"]?.string, let cause else { return }
        let index = rows.firstIndex { $0.parleyID == key || $0.artifact?.captureID == id }
        if cause == "removed" {
            if let index { rows.remove(at: index) }
            return
        }
        let title = capture["title"]?.string ?? "Live call"
        var card = index.flatMap { rows[$0].artifact }
            ?? MessageRow.Artifact(docID: "", title: title, source: "capture", captureID: id)
        card.title = title
        card.live = ["pending", "recording", "transcribing"].contains(capture["status"]?.string ?? "")
        card.captureKind = "live-call"
        card.durationMS = capture["duration_ms"]?.number
        card.video = (capture["frame_count"]?.number ?? 0) > 0
        if let index {
            rows[index].artifact = card
        } else if let start = capture["started_at"]?.number, let ms = Int(exactly: start.rounded()) {
            var row = MessageRow(id: ms, role: "notification", content: "", timestamp: Double(ms) / 1000, parleyID: key)
            row.kind = "artifact"
            row.artifact = card
            let at = rows.firstIndex { other in
                guard let date = other.date, let start = row.date else { return false }
                return date > start || (other.spoken && date == start)
            } ?? rows.endIndex
            rows.insert(row, at: at)
        }
    }
}

/// A live call hands the agent a digest followed by the actual request.
struct LiveAsk: Hashable {
    let request: String
    let context: [String]

    init(_ text: String) {
        let body = text.replacingOccurrences(of: #"^\s*\[voice\]\s*"#, with: "", options: .regularExpression)
        guard let marker = body.range(of: "[Request from the live call]") else {
            request = body.trimmingCharacters(in: .whitespacesAndNewlines)
            context = []
            return
        }
        request = body[marker.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
        context = body[..<marker.lowerBound].components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && $0.range(of: #"^\[Live call\b"#, options: .regularExpression) == nil }
    }

    func summary(agent: String) -> String {
        "Asked \(agent.isEmpty ? "your agent" : agent) during the call: \(request)"
    }
}

/// The capture supplies playback state and /lines supplies speech in seek order.
struct CallRecording {
    struct Line: Equatable {
        let seconds: Int
        let speaker: String
        let text: String
    }
    let lines: [Line]
    let live: Bool
    let duration: Double?

    init(metadata: Data, lines: Data, agent: String) throws {
        struct Metadata: Decodable { let capture: Capture }
        struct Speech: Decodable {
            enum Role: String, Decodable { case user, assistant }
            let role: Role
            let text: String
            let t_ms: Int
            let interrupted: Bool?
        }
        struct Response: Decodable { let lines: [Speech] }

        let decoder = JSONDecoder()
        let capture = try decoder.decode(Metadata.self, from: metadata).capture
        live = capture.isLive || capture.status == "transcribing"
        duration = capture.durationMs.map { $0 / 1000 }
        self.lines = try decoder.decode(Response.self, from: lines).lines.map { line in
            Line(seconds: line.t_ms / 1000, speaker: line.role == .user ? "You" : agent,
                 text: line.text + (line.interrupted == true ? " (cut off)" : ""))
        }
    }
}
