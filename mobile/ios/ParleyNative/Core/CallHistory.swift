import Foundation

extension MessageRow {
    var spoken: Bool {
        (kind == "live" || origin == "live") && (role == "assistant" || role == "user")
    }

    /// Stored rows can share a millisecond id. Keep that cursor for paging, but use the line's
    /// parley_id for merging and for the collection view, including when a page replaces SSE.
    var displayID: Int {
        guard spoken || artifact?.isCall == true, let parleyID else { return id }
        return Int.min / 2 + parleyID.hashValue % (Int.max / 4)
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
            var at = rows.endIndex
            while at > 0, let before = rows[at - 1].date, before > date { at -= 1 }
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
        struct List: Decodable { let frames: [[String: JSONValue]] }
        let list = try List(from: decoder)
        times = list.frames.compactMap { $0["t_ms"]?.number.flatMap(Int.init(exactly:)) }.sorted()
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
            ?? MessageRow.Artifact(docID: capture["doc_id"]?.string ?? id, title: title, source: "capture", captureID: id)
        card.title = title
        card.live = ["recording", "transcribing"].contains(capture["status"]?.string ?? "")
        card.captureKind = "live-call"
        card.durationMS = capture["duration_ms"]?.number
        card.video = (capture["frame_count"]?.number ?? 0) > 0
        if let index {
            rows[index].artifact = card
        } else if cause != "updated", let start = capture["started_at"]?.number, let ms = Int(exactly: start) {
            var row = MessageRow(id: ms, role: "notification", content: "", timestamp: start / 1000, parleyID: key)
            row.kind = "artifact"
            row.artifact = card
            let at = rows.firstIndex { ($0.date ?? .distantPast) > (row.date ?? .distantPast) } ?? rows.endIndex
            rows.insert(row, at: at)
        }
    }
}
