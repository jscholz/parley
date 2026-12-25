import Foundation

/// One chat as the proxy lists it (`GET /api/parley/sessions`).
struct ChatSummary: Codable, Identifiable, Hashable {
    let chatID: String
    let source: String?
    let title: String?
    let messageCount: Int?
    var turnCount: Int? = nil
    var toolCount: Int? = nil
    let lastActiveAt: String?
    let firstUserMessage: String?

    var id: String { chatID }

    enum CodingKeys: String, CodingKey {
        case chatID = "chat_id", source, title
        case messageCount = "message_count"
        case turnCount = "turn_count"
        case toolCount = "tool_count"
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

// VERIFY-COMPILE: shared by transcript rows and activity previews.
struct JobResult: Codable, Hashable {
    let taskName: String
    let jobID: String
    let body: String

    enum CodingKeys: String, CodingKey {
        case taskName = "task_name", jobID = "job_id", body
    }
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
    /// On a tool row: which call this is the result of.
    var toolCallID: String? = nil
    /// On an assistant row: the tools it asked for, with their arguments.
    var toolCalls: [ToolCall] = []
    /// On a tool row: the result was cut to a preview by the server.
    var truncated: Bool = false
    /// Set on a row that marks where a document or meeting came up in the chat.
    var artifact: Artifact? = nil
    /// "approval", "cron", "artifact"… for rows that are not ordinary messages.
    var kind: String? = nil
    var job: JobResult? = nil
    /// Who sent a user-role turn when it was not the user: "parley" = an instruction Parley itself sent the agent.
    var origin: String? = nil
    /// hermes' own label for a timeline event it wrote (origin "hermes").
    var displayText: String? = nil
    var itemID: String?
    var liveMetadata: LiveMetadata?
    var interrupted: Bool?

    /// A document the agent showed, or a meeting recording: what the card in the chat opens.
    struct Artifact: Codable, Hashable {
        let docID: String
        var title: String
        var format: String
        var path: String?
        var source: String?
        var captureID: String?
        /// A meeting still being recorded or transcribed.
        var live: Bool

        var captureKind: String?
        var durationMS: Double?
        var video: Bool?
        var textOnly: Bool?

        enum CodingKeys: String, CodingKey {
            case title, format, path, source, live, video
            case textOnly = "text_only"
            case docID = "doc_id", captureID = "capture_id", captureKind = "capture_kind", durationMS = "duration_ms"
        }

        init(docID: String, title: String, format: String = "markdown", path: String? = nil, source: String? = nil, captureID: String? = nil, live: Bool = false) {
            self.docID = docID; self.title = title; self.format = format; self.path = path; self.source = source; self.captureID = captureID; self.live = live
        }

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            docID = (try? c.decode(String.self, forKey: .docID)) ?? ""
            title = (try? c.decode(String.self, forKey: .title)) ?? "Document"
            format = (try? c.decode(String.self, forKey: .format)) ?? "text"
            path = try? c.decode(String.self, forKey: .path)
            source = try? c.decode(String.self, forKey: .source)
            captureID = try? c.decode(String.self, forKey: .captureID)
            captureKind = try? c.decode(String.self, forKey: .captureKind)
            durationMS = try? c.decode(Double.self, forKey: .durationMS)
            textOnly = try? c.decode(Bool.self, forKey: .textOnly)
            video = try? c.decode(Bool.self, forKey: .video)
            live = (try? c.decode(Bool.self, forKey: .live)) ?? false
        }

        var isMeeting: Bool { source == "capture" || captureID != nil }
        /// The same document as the shelf knows it.
        func shelfDoc(chat: String, date: Date?, card: String? = nil) -> ShelfDoc {
            var doc = ShelfDoc(id: docID, title: title, path: path, format: format, source: source, captureId: captureID, chatId: chat,
                               updatedAt: (date ?? Date()).timeIntervalSince1970 * 1000)
            doc.captureKind = captureKind
            doc.durationMS = durationMS
            doc.artifactId = card
            doc.artifactChatId = card == nil ? nil : chat
            return doc
        }
    }

    struct ToolCall: Codable, Hashable {
        let id: String
        let name: String
        /// The arguments as the JSON text the model wrote.
        let arguments: String
    }

    enum CodingKeys: String, CodingKey {
        case id, role, content, timestamp, toolName, attachments, truncated, artifact, kind, job, origin
        case displayText = "display_text"
        case liveMetadata = "live_ask"
        case itemID = "item_id", interrupted
        case parleyID = "parley_id", toolCallID = "tool_call_id", toolCalls = "tool_calls"
    }

    init(id: Int, role: String, content: String, timestamp: Double? = nil, toolName: String? = nil,
         parleyID: String? = nil, attachments: [RowAttachment] = [], toolCallID: String? = nil, toolCalls: [ToolCall] = []) {
        self.id = id; self.role = role; self.content = content; self.timestamp = timestamp; self.toolName = toolName
        self.parleyID = parleyID; self.attachments = attachments; self.toolCallID = toolCallID; self.toolCalls = toolCalls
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
        toolCallID = try? c.decode(String.self, forKey: .toolCallID)
        truncated = (try? c.decode(Bool.self, forKey: .truncated)) ?? false
        artifact = try? c.decode(Artifact.self, forKey: .artifact)
        kind = try? c.decode(String.self, forKey: .kind)
        job = try? c.decode(JobResult.self, forKey: .job)
        origin = try? c.decode(String.self, forKey: .origin)
        itemID = try? c.decode(String.self, forKey: .itemID)
        liveMetadata = try? c.decode(LiveMetadata.self, forKey: .liveMetadata)
        interrupted = try? c.decode(Bool.self, forKey: .interrupted)
        displayText = try? c.decode(String.self, forKey: .displayText)
        // From the server: [{id, function: {name, arguments}}]. From our own cache: [{id, name, arguments}].
        struct Wire: Decodable {
            struct Function: Decodable { let name: String?; let arguments: String? }
            let id: String?; let function: Function?; let name: String?; let arguments: String?
        }
        toolCalls = ((try? c.decode([Wire].self, forKey: .toolCalls)) ?? []).compactMap { call in
            guard let id = call.id, let name = call.function?.name ?? call.name else { return nil }
            return ToolCall(id: id, name: name, arguments: call.function?.arguments ?? call.arguments ?? "")
        }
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
    /// Set when this reply is the output of a scheduled job: the job's name. `text` is then the output alone.
    var cronJob: String?
    /// For the user's own messages: how far the message has got.
    var delivery: Delivery?
    var verdict: LiveVerdict?
    var interrupted = false
    var liveMetadata: LiveMetadata?

    enum Delivery: Hashable {
        /// Leaving this device.
        case sending
        /// The server has taken it.
        case accepted
        /// Saved in the chat.
        case delivered
        /// The agent has started on it (or answered).
        case seen
    }

    /// A scheduled job's output arrives as "Cronjob Response: <name>\n(job_id: <id>)\n-----\n\n<output>" and
    /// usually ends with a "To stop or manage this job…" line. Returns the name and the output on their own.
    static func splitCron(_ text: String, result: JobResult? = nil) -> (job: String, body: String)? {
        if let result { return (result.taskName, result.body) }
        guard text.hasPrefix("Cronjob Response:") else { return nil }
        let pattern = #"^Cronjob Response:\s*(.+?)\s*\n\(job_id:\s*[^)]+\)\s*\n-+\s*\n+([\s\S]*?)(?:\n+To stop or manage this job[^\n]*\.?\s*)?$"#
        guard let regex = try? NSRegularExpression(pattern: pattern),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let job = Range(match.range(at: 1), in: text), let body = Range(match.range(at: 2), in: text) else { return nil }
        return (String(text[job]), String(text[body]).trimmingCharacters(in: .whitespacesAndNewlines))
    }
}

/// A pinned message, as the pins list returns it.
struct PinnedMessage: Identifiable, Hashable {
    var chatID: String = ""
    let key: String
    let role: String
    let text: String
    let date: Date?
    var pinnedAt: Double = 0
    var id: String { chatID + "|" + key }
}

struct MessagePage: Codable {
    let messages: [MessageRow]
    let hasMore: Bool?
    /// Cursor for the page before this one. Row ids are NOT in order (some rows carry time-based ids), so the
    /// server's cursor is the only safe way to page.
    let firstId: Int?
    /// For a window fetched around one message: the cursor for the page after it, and whether there is one.
    var lastId: Int? = nil
    var hasMoreNewer: Bool? = nil
    var targetFound: Bool? = nil
    /// The agent is in the middle of a turn in this chat right now.
    let turnActive: Bool?
}

/// What the transcript draws: rows folded into user bubbles, assistant text and one line per run of tool activity.
/// One thing the agent did between messages: the tool, what it was asked, and what came back.
struct ToolStep: Hashable, Identifiable {
    let id: Int
    let name: String
    /// The call's arguments as JSON text, when known.
    var arguments: String?
    /// The start of the tool's output (the server sends a preview of long results).
    var result: String?
    var truncated = false

    /// The arguments on one line: `name: slack-api · limit: 20`. Long values are cut.
    var argumentSummary: String {
        guard let arguments, let data = arguments.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any], !object.isEmpty else {
            return (arguments ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return object.keys.sorted().map { key in
            var value = "\(object[key]!)".replacingOccurrences(of: "\n", with: " ")
            if value.count > 80 { value = String(value.prefix(80)) + "…" }
            return "\(key): \(value)"
        }.joined(separator: " · ")
    }
}

enum TranscriptItem: Identifiable, Hashable {
    case user(Message)
    case assistant(Message)
    case spoken(Message, role: String)
    case tools(id: Int, steps: [ToolStep])
    /// The agent is working and has not produced the next piece yet.
    case working(id: Int)
    /// Where a document or a meeting came up: a card that opens it.
    case artifact(id: Int, key: String?, artifact: MessageRow.Artifact, date: Date?)
    /// A quiet line from the app itself (not a message): "Recording started…".
    case note(id: Int, text: String)
    /// The agent asked permission to run a command; answered from the card while it is still waiting.
    case approval(id: Int, key: String?, text: String, date: Date?)
    /// What the user is saying in a hands-free call, not sent yet: a live draft bubble at the end of the chat.
    case dictating(id: Int, text: String)
    case liveAsk(id: Int, ask: LiveAsk)
    /// A turn Parley itself sent the agent (the meeting hand-off): a collapsed line, not the user's bubble.
    case parleyNote(id: Int, text: String, label: String?, date: Date?)

    var id: Int {
        switch self {
        case .user(let m), .assistant(let m), .spoken(let m, _): return m.id
        case .liveAsk(let id, _): return id
        case .tools(let id, _), .working(let id), .artifact(let id, _, _, _), .note(let id, _), .approval(let id, _, _, _), .parleyNote(let id, _, _, _), .dictating(let id, _): return id
        }
    }

    /// What to add to a chat's items while a meeting is being recorded into it: a line saying so and the meeting's
    /// card, straight away, before the server has anything to show. Nothing once the server's own card is there.
    static func recordingOverlay(items: [TranscriptItem], captureID: String?, title: String) -> [TranscriptItem] {
        guard let captureID else { return [] }
        let known = items.contains { if case .artifact(_, _, let a, _) = $0 { return a.captureID == captureID } else { return false } }
        if known { return [] }
        return [
            .note(id: Int.max - 11, text: "Recording started. The transcript builds as you talk, and you can keep messaging the agent while it records."),
            .artifact(id: Int.max - 10, key: nil,
                      artifact: MessageRow.Artifact(docID: "", title: title, format: "markdown", source: "capture", captureID: captureID, live: true), date: nil),
        ]
    }

    var displayDate: Date? {
        switch self {
        case .user(let message), .assistant(let message), .spoken(let message, _): return message.date
        case .artifact(_, _, _, let date), .approval(_, _, _, let date), .parleyNote(_, _, _, let date): return date
        default: return nil
        }
    }

    static func foldTools(_ steps: [ToolStep], into items: inout [TranscriptItem], streaming: Bool = false) -> Bool {
        for index in items.indices.reversed() {
            switch items[index] {
            case .spoken, .note, .working: continue
            case .liveAsk(let id, var ask) where ask.reply == nil || ask.metadata != nil:
                // The live list starts at step one. History may already own its prefix.
                ask.tools.append(contentsOf: steps.dropFirst(streaming ? ask.tools.count : 0))
                items[index] = .liveAsk(id: id, ask: ask)
                return true
            default: return false
            }
        }
        return false
    }

    /// Speech and tool steps can arrive while the verifier is working.
    /// Only the first ordinary answer in this turn belongs to the check.
    static func foldVerification(_ text: String, into items: inout [TranscriptItem]) -> Bool {
        for index in items.indices.reversed() {
            switch items[index] {
            case .spoken, .tools, .note, .working: continue
            case .liveAsk(let id, var ask):
                guard ask.metadata == nil, ask.reply == nil else { return false }
                guard ask.voicedAnswer != nil else {
                    ask.readDelegation(text)
                    items[index] = .liveAsk(id: id, ask: ask)
                    return ask.meeting
                }
                ask.readVerification(text)
                items[index] = .liveAsk(id: id, ask: ask)
                placeHandovers(&items)
                return true
            default: return false
            }
        }
        return false
    }

    /// Rows must be in display order. Empty assistant rows (pure tool-call carriers) and bookkeeping roles are dropped.
    static func fold(_ rows: [MessageRow]) -> [TranscriptItem] {
        // A durable reply can sort before its request. Pair by call,
        // generation and turn before projecting either row.
        var asks: [LiveMetadata.Turn: LiveAsk] = [:]
        for row in rows where row.role == "user" && row.origin == "live_ask" {
            guard let turn = row.liveMetadata?.turn else { continue }
            asks[turn] = LiveAsk(row.content, attachments: row.attachments.count, files: row.attachments, metadata: row.liveMetadata)
        }
        if !asks.isEmpty {
            for row in rows where row.role == "assistant" && !row.spoken {
                guard let turn = row.liveMetadata?.turn, var ask = asks[turn], ask.metadata?.answer == nil else { continue }
                let value = row.content.trimmingCharacters(in: .whitespacesAndNewlines)
                if !value.isEmpty { ask.readDelegation(value); asks[turn] = ask }
            }
        }
        var recovered = Set<LiveMetadata.Turn>()
        var out: [TranscriptItem] = []
        var run: [ToolStep] = []
        var runID = 0
        var arguments: [String: String] = [:]      // call id -> arguments, from the assistant rows that asked
        func flush() {
            guard !run.isEmpty else { return }
            if !foldTools(run, into: &out) { out.append(.tools(id: runID, steps: run)) }
            run = []
        }
        for row in rows {
            if row.role == "user", row.origin == "live_ask" {
                flush()
                let ask = row.liveMetadata?.turn.flatMap { asks[$0] }
                    ?? LiveAsk(row.content, attachments: row.attachments.count, files: row.attachments, metadata: row.liveMetadata)
                out.append(.liveAsk(id: row.id, ask: ask))
                continue
            }
            if row.spoken {
                let words = row.content.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !words.isEmpty else { continue }
                flush()
                out.append(.spoken(Message(id: row.displayID, key: row.parleyID, text: row.content, date: row.date, interrupted: row.interrupted == true, liveMetadata: row.liveMetadata), role: row.role))
                continue
            }
            for call in row.toolCalls { arguments[call.id] = call.arguments }
            switch row.role {
            case "tool":
                if run.isEmpty { runID = row.id }
                run.append(ToolStep(id: row.id, name: row.toolName ?? "tool", arguments: row.toolCallID.flatMap { arguments[$0] },
                                    result: row.content.isEmpty ? nil : row.content, truncated: row.truncated))
            case "user":
                // Not the user's words: Parley's own instruction to the agent, or a timeline event hermes wrote.
                if row.origin == "parley" || row.origin == "hermes" {
                    flush()
                    out.append(.parleyNote(id: row.id, text: row.content, label: row.displayText, date: row.date))
                    continue
                }
                flush()
                // With real attachments on the row, the "📎 n attachments" stand-in is not needed.
                let text = stripSpeakerPrefix(row.content, mentionAttachments: row.attachments.isEmpty)
                out.append(.user(Message(id: row.id, key: row.parleyID, text: text, date: row.date, attachments: row.attachments,
                                         delivery: .delivered)))
            case "assistant":
                let text = row.content.trimmingCharacters(in: .whitespacesAndNewlines)
                if text.isEmpty && row.job == nil { continue }
                flush()
                if let meta = row.liveMetadata {
                    let ask = meta.turn.flatMap { asks[$0] }
                    // The request may be on the preceding page.
                    if meta.meeting == true, ask == nil, let turn = meta.turn {
                        if recovered.insert(turn).inserted {
                            var fallback = LiveAsk("", metadata: meta)
                            if meta.answer == nil { fallback.readDelegation(text) }
                            out.append(.liveAsk(id: row.id, ask: fallback))
                        }
                        continue
                    }
                    if meta.kind == "check" || ask?.metadata?.kind == "check" || ask?.meeting == true { continue }
                    out.append(.assistant(Message(id: row.id, key: row.parleyID, text: text, date: row.date)))
                } else if row.kind == "approval" {
                    out.append(.approval(id: row.id, key: row.parleyID, text: text, date: row.date))
                } else if row.kind == nil || row.kind == "cron", let cron = Message.splitCron(text, result: row.job) {
                    out.append(.assistant(Message(id: row.id, key: row.parleyID, text: cron.body, date: row.date, cronJob: cron.job)))
                } else if !foldVerification(text, into: &out) {
                    out.append(.assistant(Message(id: row.id, key: row.parleyID, text: text, date: row.date)))
                }
            case "notification" where row.artifact != nil:
                flush()
                if let artifact = row.artifact { out.append(.artifact(id: row.displayID, key: row.parleyID, artifact: artifact, date: row.date)) }
            default:
                continue
            }
        }
        flush()
        placeHandovers(&out)
        // A saved message with anything from the agent after it has been seen.
        var agentAfter = false
        for i in out.indices.reversed() {
            switch out[i] {
            case .user(var message):
                if agentAfter { message.delivery = .seen; out[i] = .user(message) }
            case .assistant, .tools, .working, .approval:
                agentAfter = true
            case .artifact, .note, .liveAsk, .parleyNote, .dictating, .spoken:
                break
            }
        }
        return out
    }

    /// What the user typed, without the notes hermes appends for the model when files are attached
    /// (same rules as the web client's `stripAttachmentNotes`), plus a one-line mention of the attachments.
    static func stripSpeakerPrefix(_ raw: String, mentionAttachments: Bool = true) -> String {
        // "[voice] " marks a dictated message for the agent; it is not something the user said.
        var text = raw.replacingOccurrences(of: #"^\s*\[voice\]\s*"#, with: "", options: [.regularExpression, .caseInsensitive])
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
        var result = rows.filter { seen.insert($0.displayID).inserted }
        // History may put the first line before its card at the same millisecond.
        for card in result where card.artifact?.isCall == true {
            guard let start = card.date,
                  let line = result.firstIndex(where: { $0.spoken && $0.date == start }),
                  let index = result.firstIndex(where: { $0.displayID == card.displayID }), line < index else { continue }
            result.remove(at: index)
            result.insert(card, at: line)
        }
        return result
    }

    /// While a turn is being saved the server can list the same message twice for a moment: once from its
    /// in-flight buffer (no `parley_id`, or a time-based id) and once as the saved row. Keep the saved one.
    /// Deliberately narrow: a row is dropped only when its twin is a properly saved row with the same role and
    /// text, and both carry times at most two minutes apart. Two unsaved rows, or two saved rows, are never merged.
    static func dropTwins(_ rows: [MessageRow]) -> [MessageRow] {
        func isSaved(_ row: MessageRow) -> Bool { row.parleyID != nil && row.id < 100_000_000_000 }
        func text(_ row: MessageRow) -> String {
            row.role == "user" ? TranscriptItem.stripSpeakerPrefix(row.content, mentionAttachments: false)
                               : row.content.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        /// Seconds, whichever unit the row came with.
        func seconds(_ row: MessageRow) -> Double? { row.timestamp.map { $0 < 1e12 ? $0 : $0 / 1000 } }
        let candidates = rows.enumerated().filter { !$0.element.spoken && ($0.element.role == "user" || $0.element.role == "assistant") }
        var drop = Set<Int>()
        var claimed = Set<Int>()        // each saved row accounts for at most one provisional twin
        let saved = candidates.filter { isSaved($0.element) }
        if !saved.isEmpty, saved.count < candidates.count {
            for (position, row) in candidates where !isSaved(row) {
                let mine = text(row)
                guard !mine.isEmpty else { continue }
                let twin = saved.first { other in
                    guard !claimed.contains(other.element.id), other.element.role == row.role, text(other.element) == mine else { return false }
                    // Close in time when both say when; otherwise close in the list (the copies sit next to each other).
                    if let a = seconds(row), let b = seconds(other.element) { return abs(a - b) <= 120 }
                    return abs(other.offset - position) <= 6
                }
                if let twin {
                    claimed.insert(twin.element.id)
                    drop.insert(row.id)
                }
            }
        }
        // The reverse case: the server has not yet matched Parley's copy (named, millisecond id) to hermes' stored
        // row (small id, no name) — for 10-40 s after a turn ends. Keep the named copy: pins, actions and jumps
        // need the name (2026-12-14, a reply showed twice after an approval). Both must say when, and agree.
        let named = candidates.filter { $0.element.parleyID != nil && $0.element.id >= 100_000_000_000 && !drop.contains($0.element.id) }
        for (_, row) in named {
            guard let at = seconds(row) else { continue }
            let mine = text(row)
            guard !mine.isEmpty else { continue }
            if let stored = candidates.first(where: { other in
                let o = other.element
                guard o.parleyID == nil, o.id < 100_000_000_000, o.role == row.role, !drop.contains(o.id), !claimed.contains(o.id),
                      let b = seconds(o), abs(at - b) <= 120 else { return false }
                return text(o) == mine
            }) {
                claimed.insert(stored.element.id)
                drop.insert(stored.element.id)
            }
        }
        return drop.isEmpty ? rows : rows.filter { !drop.contains($0.displayID) }
    }

    /// Put the newest page under the older rows already held. `replaced` is true when the page no longer overlaps
    /// what was held (more than a page arrived meanwhile, or nothing was held): the result is then the page alone,
    /// rather than a transcript with a hole in the middle, and paging must restart from the page's cursor.
    static func merged(existing: [MessageRow], newest: [MessageRow]) -> (rows: [MessageRow], replaced: Bool) {
        let fresh = dropTwins(unique(newest))
        let freshIDs = Set(fresh.map(\.displayID))
        guard let overlap = existing.firstIndex(where: { freshIDs.contains($0.displayID) }), overlap > 0 else {
            return (fresh, true)
        }
        return (Array(existing[..<overlap]) + fresh, false)
    }

    /// Put a newer page below the rows already held (reading forward from a window in the middle of a chat).
    static func appended(newer: [MessageRow], to existing: [MessageRow]) -> [MessageRow] {
        let known = Set(existing.map(\.displayID))
        return existing + unique(newer.filter { !known.contains($0.displayID) })
    }

    /// Put an older page above the rows already held.
    static func prepended(older: [MessageRow], to existing: [MessageRow]) -> [MessageRow] {
        let known = Set(existing.map(\.displayID))
        return unique(older.filter { !known.contains($0.displayID) }) + existing
    }
}

/// Markdown helpers for the composer (the same rules as the web composer's composerFormat.ts).
enum ComposerMarkdown {
    /// A message (or part of one) as a quote block ready for a reply: each line prefixed with "> ", then a blank line.
    static func quote(_ text: String) -> String {
        let lines = text.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: .newlines)
        return lines.map { "> " + $0 }.joined(separator: "\n") + "\n\n"
    }

    /// Insert `quoted` as a quote at `caret` (a UTF-16 offset, as text views count): on its own lines, with a blank
    /// line before it when there is text above, and the caret left on an empty line below it, ready for the reply.
    /// Quotes and replies interleave in the order they are written (the web composer does the same).
    static func insertQuote(_ quoted: String, into text: String, at caret: Int) -> (text: String, caret: Int) {
        let ns = text as NSString
        let at = max(0, min(caret, ns.length))
        let before = ns.substring(to: at), after = ns.substring(from: at)
        let lines = quoted.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: .newlines)
        let block = lines.map { "> " + $0 }.joined(separator: "\n")
        let lead = before.isEmpty || before.hasSuffix("\n\n") ? "" : before.hasSuffix("\n") ? "\n" : "\n\n"
        let trail = after.hasPrefix("\n\n") ? "" : after.hasPrefix("\n") ? "\n" : "\n\n"
        let head = before + lead + block
        return (head + trail + after, (head as NSString).length + 2)
    }

    /// Dictated words written in where the caret was (a UTF-16 offset), so typing, pasting and dictating can be
    /// interleaved (2026-12-17). The words are fitted to where they land, by the same rules as the web composer
    /// (dictationSplice.ts): mid-sentence the first word is lowercased (names stay: I, acronyms, mixed case, the
    /// dictation vocabulary); the closing . ! ? goes when the text after carries on in lowercase or brings its own
    /// punctuation; one space each side, none before punctuation. At the end, or with no caret, they go after
    /// what is there.
    static func insertDictation(_ words: String, into text: String, at caret: Int?, vocabulary: Set<String> = []) -> (text: String, caret: Int) {
        let r = spliceDictation(words, into: text, at: caret, vocabulary: vocabulary)
        return (r.text, r.words.location + r.words.length)
    }

    /// As insertDictation, also saying where the fitted words sit in the result (UTF-16), for live dictation,
    /// which shows the phrase in progress there and replaces it as the phrase changes.
    static func spliceDictation(_ words: String, into text: String, at caret: Int?, vocabulary: Set<String> = []) -> (text: String, words: NSRange) {
        let ns = text as NSString
        guard let caret, caret < ns.length else {
            let existing = text.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
            let fitted = fitDictation(words, before: existing, after: "", vocabulary: vocabulary)
            let start = existing.isEmpty ? 0 : (existing as NSString).length + 1
            let result = existing.isEmpty ? fitted : existing + " " + fitted
            return (result, NSRange(location: start, length: (fitted as NSString).length))
        }
        let at = max(0, caret)
        let before = ns.substring(to: at), after = ns.substring(from: at)
        let fitted = fitDictation(words, before: before, after: after, vocabulary: vocabulary)
        let lead = before.isEmpty || before.last!.isWhitespace ? "" : " "
        let trail = after.first.map { $0.isWhitespace || ".,;:!?)]”’".contains($0) } == true ? "" : " "
        let start = (before as NSString).length + (lead as NSString).length
        return (before + lead + fitted + trail + after, NSRange(location: start, length: (fitted as NSString).length))
    }

    /// Words a sentence cannot end on: a full stop after one of these at the join of two dictated phrases came from
    /// a pause, not from the speaker (2026-12-17).
    static let openEnders: Set<String> = [
        "a", "an", "the", "to", "of", "in", "on", "at", "for", "with", "from", "by", "about", "into", "onto", "over",
        "under", "between", "through", "and", "or", "but", "nor", "because", "so", "that", "which", "who", "whose",
        "whom", "my", "your", "his", "her", "our", "their", "its", "is", "are", "was", "were", "be", "been", "being",
        "will", "would", "can", "could", "should", "shall", "may", "might", "must", "do", "does", "did", "have", "has",
        "had", "than", "as", "if", "when", "while", "not", "very", "just", "this", "these", "those", "some", "any",
        "every", "each", "we", "you", "he", "she", "they", "i'm", "you're", "we're", "they're", "it's", "let's",
    ]
    /// Words that, opening the next dictated phrase, carry the previous sentence on.
    static let continuers: Set<String> = ["and", "but", "or", "nor", "so", "because", "which", "that", "who", "whom", "whose", "than"]

    /// The join of two dictated phrases: does the full stop at the end of `before` (the previous phrase) belong to a
    /// pause rather than to the sentence? True when the previous phrase ends on a word a sentence cannot end on, or
    /// the next opens like a continuation. Only "." — never "?", "!" or "…".
    static func pauseStop(before: String, next: String) -> Bool {
        let b = before.replacingOccurrences(of: #"[ \t]+$"#, with: "", options: .regularExpression)
        guard b.hasSuffix("."), !b.hasSuffix("..") else { return false }
        let lastWord = b.dropLast().split(whereSeparator: { $0.isWhitespace }).last.map { String($0).lowercased().trimmingCharacters(in: .punctuationCharacters) } ?? ""
        let firstWord = next.split(whereSeparator: { $0.isWhitespace }).first.map { String($0).lowercased().trimmingCharacters(in: .punctuationCharacters) } ?? ""
        return openEnders.contains(lastWord) || continuers.contains(firstWord)
    }

    /// Does the text before the insertion point end a sentence (or is there none)?
    static func startsSentence(_ before: String) -> Bool {
        let t = before.replacingOccurrences(of: #"[ \t]+$"#, with: "", options: .regularExpression)
        if t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || t.hasSuffix("\n") { return true }
        return t.range(of: #"[.!?]["'”’)\]]*$"#, options: .regularExpression) != nil
    }

    /// The dictated words as they should be written between `before` and `after`.
    static func fitDictation(_ words: String, before: String, after: String, vocabulary: Set<String> = []) -> String {
        var t = words.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return t }
        if !startsSentence(before), let r = t.range(of: #"^[A-Za-z][\p{L}\p{N}'’-]*"#, options: .regularExpression) {
            let word = String(t[r])
            let keeps = word == "I" || word.hasPrefix("I'") || word.hasPrefix("I’")
                || word.range(of: #"^[A-Z0-9]{2,}$"#, options: .regularExpression) != nil
                || word.dropFirst().contains(where: \.isUppercase)
                || vocabulary.contains(word) || vocabulary.contains { $0.hasPrefix(word + " ") }
            if word.first!.isUppercase, !keeps { t = word.prefix(1).lowercased() + t.dropFirst() }
        }
        let rest = after.drop { $0 == " " || $0 == "\t" }
        if let first = rest.first {
            if first.isLowercase { t = t.replacingOccurrences(of: #"[.!?]+$"#, with: "", options: .regularExpression) }
            else if ".,;:!?".contains(first) { t = t.replacingOccurrences(of: #"[.,;:!?]+$"#, with: "", options: .regularExpression) }
        }
        return t
    }

    /// The text after typing a newline at the end of `old`: a list or numbered-list line continues on the
    /// new line; an empty item ends the list instead. nil when nothing should change (an ordinary newline).
    static func continueList(old: String, new: String) -> String? {
        guard new == old + "\n" else { return nil }
        let line = old.components(separatedBy: "\n").last ?? ""
        guard let m = line.wholeMatch(of: #/(\s*)(?:([-*+])|(\d+)([.)]))\s(.*)/#) else { return nil }
        let indent = String(m.1)
        if m.5.trimmingCharacters(in: .whitespaces).isEmpty {
            return String(old.dropLast(line.count))      // empty item: drop its marker, no new item
        }
        let next: String
        if let bullet = m.2 { next = "\(bullet) " }
        else if let num = m.3, let n = Int(num), let delim = m.4 { next = "\(n + 1)\(delim) " }
        else { return nil }
        return new + indent + next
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
    /// "119 turns · 1.5k tools": how much work a chat holds.
    static func workSummary(_ chat: ChatSummary) -> String {
        func short(_ n: Int) -> String { n >= 1000 ? String(format: "%.1fk", Double(n) / 1000) : String(n) }
        var parts: [String] = []
        if let turns = chat.turnCount, turns > 0 { parts.append("\(short(turns)) \(turns == 1 ? "turn" : "turns")") }
        if let tools = chat.toolCount, tools > 0 { parts.append("\(short(tools)) \(tools == 1 ? "tool call" : "tool calls")") }
        return parts.joined(separator: " · ")
    }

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

/// What is in a chat's composer, kept per chat across launches, plus the text last cleared from it. Clearing is
/// undoable with no time limit: the cleared text stays until it is restored or something else is cleared.
struct ComposerDraft: Codable, Equatable {
    var text = ""
    var cleared: String?

    var canRestore: Bool { !(cleared ?? "").isEmpty }

    /// Empty the composer, keeping what was there for undo. False if there was nothing to clear.
    mutating func clear() -> Bool {
        guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        cleared = text
        text = ""
        return true
    }

    /// Put the cleared text back. It is appended, never overwrites: anything typed since the clear is kept.
    mutating func restore() -> Bool {
        guard let buffer = cleared, !buffer.isEmpty else { return false }
        cleared = nil
        let current = text.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
        text = current.isEmpty ? buffer : current + "\n\n" + buffer
        return true
    }

    static func load(chat: String, from defaults: UserDefaults = .standard) -> ComposerDraft {
        guard let data = defaults.data(forKey: "draft:" + chat), let draft = try? JSONDecoder().decode(ComposerDraft.self, from: data) else {
            return ComposerDraft()
        }
        return draft
    }

    func save(chat: String, to defaults: UserDefaults = .standard) {
        if text.isEmpty, !canRestore {
            defaults.removeObject(forKey: "draft:" + chat)
        } else if let data = try? JSONEncoder().encode(self) {
            defaults.set(data, forKey: "draft:" + chat)
        }
    }
}

/// What the server's search found: chats whose title matches, and individual messages.
struct SearchResults: Equatable {
    struct ChatHit: Identifiable, Equatable {
        let chatID: String
        let title: String
        let snippet: String
        var id: String { chatID }
    }
    struct MessageHit: Identifiable, Equatable {
        let chatID: String
        let messageKey: String?
        let chatTitle: String
        let role: String
        let snippet: String
        let date: Date?
        var id: String { chatID + "|" + (messageKey ?? snippet) }
    }
    var chats: [ChatHit] = []
    var messages: [MessageHit] = []
    var isEmpty: Bool { chats.isEmpty && messages.isEmpty }

    /// Lenient: the server sends numbers as numbers or as strings depending on the field.
    static func parse(_ data: Data) -> SearchResults {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return SearchResults() }
        func text(_ value: Any?) -> String? { (value as? String) ?? (value as? NSNumber)?.stringValue }
        func time(_ value: Any?) -> Date? {
            guard let seconds = (value as? NSNumber)?.doubleValue ?? (value as? String).flatMap(Double.init) else { return nil }
            return Date(timeIntervalSince1970: seconds < 1e12 ? seconds : seconds / 1000)
        }
        var out = SearchResults()
        for item in object["sessions"] as? [[String: Any]] ?? [] {
            guard let id = text(item["id"]) else { continue }
            out.chats.append(ChatHit(chatID: id, title: text(item["title"]) ?? "Chat", snippet: text(item["snippet"]) ?? ""))
        }
        for item in object["hits"] as? [[String: Any]] ?? [] {
            guard text(item["capture_kind"]) != "live-call", text(item["kind"]) != "live-call",
                  text(item["kind"]) != "live", text(item["origin"]) != "live" else { continue }
            guard let id = text(item["session_id"]) else { continue }
            out.messages.append(MessageHit(chatID: id, messageKey: text(item["message_id"]), chatTitle: text(item["session_title"]) ?? "Chat",
                                           role: text(item["role"]) ?? "assistant", snippet: text(item["snippet"]) ?? "", date: time(item["timestamp"])))
        }
        return out
    }
}

/// Rewinding and forking. hermes gives chat clients two commands and nothing finer: `/undo N` removes the last N
/// user turns and everything after them; `/branch <title>` copies the whole chat and replies with a link to the copy.
/// So "rewind to this message" is an undo of that message and every later one, and "fork from this message" is a
/// branch followed by an undo, in the copy, of the turns after it.
enum TurnMath {
    /// A user turn as hermes counts it: a message, not a slash command (those never enter the chat's history).
    static func isUserTurn(_ row: MessageRow) -> Bool {
        row.role == "user" && !row.spoken && !row.content.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
    }

    private static func index(of key: String, in rows: [MessageRow]) -> Int? {
        rows.firstIndex { $0.parleyID == key || String($0.id) == key }
    }

    /// Turns to undo so that the message and everything after it go: the message itself (when it is a user turn)
    /// plus every later user turn. 0 when the message is not in `rows`.
    static func userTurns(from key: String, in rows: [MessageRow]) -> Int {
        guard let at = index(of: key, in: rows) else { return 0 }
        return rows[at...].filter(isUserTurn).count
    }

    /// User turns strictly after the message: what a fork has to undo in the copy. Nil when the message is not in
    /// `rows` (so the caller cannot mistake "not found" for "nothing to undo").
    static func userTurns(after key: String, in rows: [MessageRow]) -> Int? {
        guard let at = index(of: key, in: rows) else { return nil }
        return rows[(at + 1)...].filter(isUserTurn).count
    }

    /// The id of the copy, from the `…?chat=<id>` link in hermes' reply to `/branch`.
    static func branchChatID(inReply text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: #"[?&]chat=([^&\s)"'>\]]+)"#),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              let range = Range(match.range(at: 1), in: text) else { return nil }
        return String(text[range]).removingPercentEncoding
    }
}
