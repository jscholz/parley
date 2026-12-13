import Foundation

/// One chat as the proxy lists it (`GET /api/parley/sessions`).
struct ChatSummary: Codable, Identifiable, Hashable {
    let chatID: String
    let source: String?
    let title: String?
    let messageCount: Int?
    let lastActiveAt: String?
    let firstUserMessage: String?

    var id: String { chatID }

    enum CodingKeys: String, CodingKey {
        case chatID = "chat_id", source, title
        case messageCount = "message_count"
        case lastActiveAt = "last_active_at"
        case firstUserMessage = "first_user_message"
    }

    var displayTitle: String {
        if let t = title?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty { return t }
        if let f = firstUserMessage?.trimmingCharacters(in: .whitespacesAndNewlines), !f.isEmpty { return f }
        return "New chat"
    }

    var lastActive: Date? { lastActiveAt.flatMap(ChatSummary.parseDate) }

    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f
    }()
    private static let isoPlain = ISO8601DateFormatter()
    static func parseDate(_ s: String) -> Date? { isoFractional.date(from: s) ?? isoPlain.date(from: s) }
}

struct ChatListResponse: Codable { let sessions: [ChatSummary] }

/// A file sent with a message, as a transcript row lists it.
struct RowAttachment: Codable, Hashable {
    let fileName: String?
    let mimeType: String?
    /// Server path of the file, e.g. `/api/parley/uploads/<message>/<index>`.
    let url: String?
    let thumbUrl: String?
    let purged: Bool?

    var isImage: Bool { (mimeType ?? "").hasPrefix("image/") }
}

/// One transcript row (`GET /api/parley/sessions/{chat}/messages`).
struct MessageRow: Codable, Identifiable, Hashable {
    let id: Int
    let role: String
    let content: String
    let timestamp: Double?
    let toolName: String?
    /// The message's stable name across devices (`msg_…`, `umsg_…`); pins refer to it.
    let parleyID: String?
    let attachments: [RowAttachment]

    enum CodingKeys: String, CodingKey { case id, role, content, timestamp, toolName, attachments; case parleyID = "parley_id" }

    init(id: Int, role: String, content: String, timestamp: Double? = nil, toolName: String? = nil,
         parleyID: String? = nil, attachments: [RowAttachment] = []) {
        self.id = id; self.role = role; self.content = content; self.timestamp = timestamp; self.toolName = toolName
        self.parleyID = parleyID; self.attachments = attachments
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        role = (try? c.decode(String.self, forKey: .role)) ?? "unknown"
        // Content is a string on every row seen so far; anything else renders empty rather than failing the page.
        content = (try? c.decode(String.self, forKey: .content)) ?? ""
        timestamp = try? c.decode(Double.self, forKey: .timestamp)
        toolName = try? c.decode(String.self, forKey: .toolName)
        parleyID = try? c.decode(String.self, forKey: .parleyID)
        attachments = (try? c.decode([RowAttachment].self, forKey: .attachments)) ?? []
    }

    /// Seconds on this server; other backends send milliseconds.
    var date: Date? { timestamp.map { Date(timeIntervalSince1970: $0 < 1e12 ? $0 : $0 / 1000) } }
}

/// One message as drawn.
struct Message: Hashable {
    let id: Int
    /// `parley_id`; nil for a message that is not saved yet.
    var key: String?
    var text: String
    var date: Date?
    var attachments: [RowAttachment] = []
    /// Sent from this device and not yet in the saved rows.
    var pending = false
}

struct MessagePage: Codable {
    let messages: [MessageRow]
    let hasMore: Bool?
    /// Cursor for the page before this one. Row ids are NOT in order (some rows carry time-based ids), so the
    /// server's cursor is the only safe way to page.
    let firstId: Int?
    /// The agent is in the middle of a turn in this chat right now.
    let turnActive: Bool?
}

/// What the transcript draws: rows folded into user bubbles, assistant text and one line per run of tool activity.
enum TranscriptItem: Identifiable, Hashable {
    case user(Message)
    case assistant(Message)
    case tools(id: Int, names: [String])
    /// The agent is working and has not produced the next piece yet.
    case working(id: Int)

    var id: Int {
        switch self {
        case .user(let m), .assistant(let m): return m.id
        case .tools(let id, _), .working(let id): return id
        }
    }

    /// Rows must be in display order. Empty assistant rows (pure tool-call carriers) and bookkeeping roles are dropped.
    static func fold(_ rows: [MessageRow]) -> [TranscriptItem] {
        var out: [TranscriptItem] = []
        var run: [String] = []
        var runID = 0
        func flush() {
            if !run.isEmpty { out.append(.tools(id: runID, names: run)); run = [] }
        }
        for row in rows {
            switch row.role {
            case "tool":
                if run.isEmpty { runID = row.id }
                run.append(row.toolName ?? "tool")
            case "user":
                flush()
                // With real attachments on the row, the "📎 n attachments" stand-in is not needed.
                let text = stripSpeakerPrefix(row.content, mentionAttachments: row.attachments.isEmpty)
                out.append(.user(Message(id: row.id, key: row.parleyID, text: text, date: row.date, attachments: row.attachments)))
            case "assistant":
                let text = row.content.trimmingCharacters(in: .whitespacesAndNewlines)
                if text.isEmpty { continue }
                flush()
                out.append(.assistant(Message(id: row.id, key: row.parleyID, text: text, date: row.date)))
            default:
                continue
            }
        }
        flush()
        return out
    }

    /// What the user typed, without the notes hermes appends for the model when files are attached
    /// (same rules as the web client's `stripAttachmentNotes`), plus a one-line mention of the attachments.
    static func stripSpeakerPrefix(_ raw: String, mentionAttachments: Bool = true) -> String {
        var text = raw
        for pattern in [
            #"\s*<\s*memory-context\s*>[\s\S]*?</\s*memory-context\s*>\s*"#,
            #"(?m)^\[PDF attached: [^\n]*\](?:\n[\s\S]*?)?\n\[end of PDF: [^\n]*\]$"#,
            #"(?m)^\[File attached: [^\n]*\](?:\n[\s\S]*?)?\n\[end of file: [^\n]*\]$"#,
            #"(?m)^\[Audio attached: [^\n]*\](?:\n[\s\S]*?)?\n\[end of audio: [^\n]*\]$"#,
        ] {
            text = text.replacingOccurrences(of: pattern, with: "\n\n", options: [.regularExpression, .caseInsensitive])
        }
        var attachments = raw.components(separatedBy: "[PDF attached: ").count - 1
            + raw.components(separatedBy: "[File attached: ").count - 1
            + raw.components(separatedBy: "[Audio attached: ").count - 1
        let noteLine = #"^\[(?:Image attached(?: at)?: [^\]\n]*|screenshot|\d+ (?:images?|pages?|files?|attachments?)|image content removed[^\]\n]*)\]$"#
        var kept: [String] = []
        for line in text.components(separatedBy: "\n") {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.range(of: noteLine, options: [.regularExpression, .caseInsensitive]) != nil {
                if trimmed.lowercased().hasPrefix("[image attached") { attachments += 1 }
                continue
            }
            kept.append(line)
        }
        text = kept.joined(separator: "\n")
            .replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard attachments > 0, mentionAttachments else { return text }
        let note = attachments == 1 ? "📎 1 attachment" : "📎 \(attachments) attachments"
        return text.isEmpty ? note : text + "\n" + note
    }
}

/// Joining pages of a transcript. Row ids are NOT in order (state.db ids and time-based ids are mixed in one
/// page, in display order), so rows are only ever matched by identity, never compared.
enum TranscriptMerge {
    static func unique(_ rows: [MessageRow]) -> [MessageRow] {
        var seen = Set<Int>()
        return rows.filter { seen.insert($0.id).inserted }
    }

    /// Put the newest page under the older rows already held. `replaced` is true when the page no longer overlaps
    /// what was held (more than a page arrived meanwhile, or nothing was held): the result is then the page alone,
    /// rather than a transcript with a hole in the middle, and paging must restart from the page's cursor.
    static func merged(existing: [MessageRow], newest: [MessageRow]) -> (rows: [MessageRow], replaced: Bool) {
        let fresh = unique(newest)
        let freshIDs = Set(fresh.map(\.id))
        guard let overlap = existing.firstIndex(where: { freshIDs.contains($0.id) }), overlap > 0 else {
            return (fresh, true)
        }
        return (Array(existing[..<overlap]) + fresh, false)
    }

    /// Put an older page above the rows already held.
    static func prepended(older: [MessageRow], to existing: [MessageRow]) -> [MessageRow] {
        let known = Set(existing.map(\.id))
        return unique(older.filter { !known.contains($0.id) }) + existing
    }
}

/// The chat list, cut into Pinned and then by how recently each chat was active. Order inside a section is the
/// order given (the server's: newest activity first); pinned chats keep the pin order.
struct ChatSection: Identifiable, Equatable {
    let title: String
    let chats: [ChatSummary]
    var id: String { title }

    static func group(_ chats: [ChatSummary], pinned: [String], now: Date, calendar: Calendar = .current) -> [ChatSection] {
        var sections: [ChatSection] = []
        let byID = Dictionary(chats.map { ($0.chatID, $0) }, uniquingKeysWith: { first, _ in first })
        let pinnedChats = pinned.compactMap { byID[$0] }
        if !pinnedChats.isEmpty { sections.append(ChatSection(title: "Pinned", chats: pinnedChats)) }
        let pinnedIDs = Set(pinned)
        let startOfToday = calendar.startOfDay(for: now)
        // Same cuts and names as the web sidebar: counted from local midnight.
        var buckets: [(String, [ChatSummary])] = [("Today", []), ("Yesterday", []), ("This week", []), ("Last week", []), ("Older", [])]
        for chat in chats where !pinnedIDs.contains(chat.chatID) {
            let days = chat.lastActive.map { calendar.dateComponents([.day], from: calendar.startOfDay(for: $0), to: startOfToday).day ?? 0 } ?? Int.max
            let index = days <= 0 ? 0 : days == 1 ? 1 : days <= 7 ? 2 : days <= 14 ? 3 : 4
            buckets[index].1.append(chat)
        }
        for (title, list) in buckets where !list.isEmpty { sections.append(ChatSection(title: title, chats: list)) }
        return sections
    }

    /// "now", "12m", "3h", then the weekday or date: short enough to sit beside a title.
    static func shortAge(_ date: Date, now: Date, calendar: Calendar = .current) -> String {
        let seconds = now.timeIntervalSince(date)
        if seconds < 60 { return "now" }
        if seconds < 3600 { return "\(Int(seconds / 60))m" }
        if calendar.isDate(date, inSameDayAs: now) { return "\(Int(seconds / 3600))h" }
        if seconds < 7 * 86400 { return date.formatted(.dateTime.weekday(.abbreviated)) }
        return date.formatted(.dateTime.day().month(.abbreviated))
    }
}

struct UnreadChat: Codable {
    let chatID: String
    let unreadCount: Int?
    let markedUnread: Bool?
    enum CodingKeys: String, CodingKey { case chatID = "chat_id"; case unreadCount = "unread_count"; case markedUnread = "marked_unread" }
    var isUnread: Bool { (unreadCount ?? 0) > 0 || markedUnread == true }
}

/// A file picked in the composer, ready to send.
struct OutgoingAttachment: Identifiable, Hashable {
    let id = UUID()
    let data: Data
    let mimeType: String
    let fileName: String

    var kind: String {
        if mimeType.hasPrefix("image/") { return "image" }
        if mimeType.hasPrefix("video/") { return "video" }
        if mimeType.hasPrefix("audio/") { return "audio" }
        return "file"
    }
}
