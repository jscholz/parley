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

/// One transcript row (`GET /api/parley/sessions/{chat}/messages`).
struct MessageRow: Codable, Identifiable, Hashable {
    let id: Int
    let role: String
    let content: String
    let timestamp: Double?
    let toolName: String?

    enum CodingKeys: String, CodingKey { case id, role, content, timestamp, toolName }

    init(id: Int, role: String, content: String, timestamp: Double? = nil, toolName: String? = nil) {
        self.id = id; self.role = role; self.content = content; self.timestamp = timestamp; self.toolName = toolName
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        role = (try? c.decode(String.self, forKey: .role)) ?? "unknown"
        // Content is a string on every row seen so far; anything else renders empty rather than failing the page.
        content = (try? c.decode(String.self, forKey: .content)) ?? ""
        timestamp = try? c.decode(Double.self, forKey: .timestamp)
        toolName = try? c.decode(String.self, forKey: .toolName)
    }

    var date: Date? { timestamp.map { Date(timeIntervalSince1970: $0) } }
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
    case user(id: Int, text: String, date: Date?)
    case assistant(id: Int, text: String)
    case tools(id: Int, names: [String])
    /// The agent is working and has not produced the next piece yet.
    case working(id: Int)

    var id: Int {
        switch self {
        case .user(let id, _, _), .assistant(let id, _), .tools(let id, _), .working(let id): return id
        }
    }

    /// Rows must be oldest-first. Empty assistant rows (pure tool-call carriers) and bookkeeping roles are dropped.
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
                out.append(.user(id: row.id, text: stripSpeakerPrefix(row.content), date: row.date))
            case "assistant":
                let text = row.content.trimmingCharacters(in: .whitespacesAndNewlines)
                if text.isEmpty { continue }
                flush()
                out.append(.assistant(id: row.id, text: text))
            default:
                continue
            }
        }
        flush()
        return out
    }

    /// What the user typed, without the notes hermes appends for the model when files are attached
    /// (same rules as the web client's `stripAttachmentNotes`), plus a one-line mention of the attachments.
    static func stripSpeakerPrefix(_ raw: String) -> String {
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
        guard attachments > 0 else { return text }
        let note = attachments == 1 ? "📎 1 attachment" : "📎 \(attachments) attachments"
        return text.isEmpty ? note : text + "\n" + note
    }
}
