import Foundation

/// Something the agent is waiting on the user for.
struct AgentQuestion: Identifiable, Equatable {
    let id: String
    let chatID: String
    /// "clarify" (answered through the questions call) or "approval" (answered by sending the choice as a message).
    let kind: String
    let question: String
    let choices: [String]
    let allowFreeText: Bool
    let expires: Date?

    init?(_ envelope: Envelope) {
        guard envelope.type == "agent_question", let id = envelope.string("question_id"), let chat = envelope.chatID,
              let question = envelope.string("question") else { return nil }
        self.id = id
        chatID = chat
        kind = envelope.string("kind") ?? "clarify"
        self.question = question
        choices = envelope.fields["choices"]?.strings ?? []
        allowFreeText = envelope.fields["allow_free_text"]?.bool ?? choices.isEmpty
        expires = envelope.number("expires_at").map { Date(timeIntervalSince1970: $0 / 1000) }
    }
}

/// A command the agent may not run until the user says so.
struct Approval: Identifiable, Equatable {
    let id: String
    let chatID: String
    /// The command, when the agent sent it separately; otherwise it is somewhere in `text`.
    let command: String?
    let reason: String?
    let text: String
    let created: Date
    let expires: Date?

    enum Answer: String, CaseIterable {
        case once = "/approve", session = "/approve session", deny = "/deny"

        /// The word the activity record uses for this answer.
        var resolution: String {
            switch self { case .once: return "approved"; case .session: return "approved_session"; case .deny: return "denied" }
        }
    }

    init?(_ envelope: Envelope, now: Date = Date()) {
        guard envelope.type == "notification", envelope.string("kind") == "approval", let chat = envelope.chatID,
              let id = envelope.string("parley_id") else { return nil }
        self.id = id
        chatID = chat
        command = envelope.string("command")
        reason = envelope.string("reason")
        text = envelope.string("content") ?? envelope.text ?? ""
        created = now
        expires = envelope.number("expires_at").map { Date(timeIntervalSince1970: $0 / 1000) }
    }

    init(id: String, chatID: String, command: String? = nil, reason: String? = nil, text: String, created: Date, expires: Date? = nil) {
        self.id = id; self.chatID = chatID; self.command = command; self.reason = reason; self.text = text
        self.created = created; self.expires = expires
    }

    /// The command to show: the one sent separately, or the first code block of the prompt.
    var shownCommand: String? {
        if let command, !command.isEmpty { return command }
        let parts = text.components(separatedBy: "```")
        guard parts.count >= 3 else { return nil }
        let block = parts[1].trimmingCharacters(in: .whitespacesAndNewlines)
        return block.isEmpty ? nil : block
    }

    /// Approvals are only worth showing for a while: until they expire, or thirty minutes when they do not say.
    func isCurrent(now: Date) -> Bool {
        if let expires { return now < expires }
        return now.timeIntervalSince(created) < 30 * 60
    }

    /// A message typed in the chat (here or on another device) that answers an approval: which answer it is.
    static func answer(in message: String) -> Answer? {
        let text = message.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if text.hasPrefix("/deny") { return .deny }
        if text.hasPrefix("/approve session") || text.hasPrefix("/approve always") { return .session }
        if text.hasPrefix("/approve") { return .once }
        return nil
    }
}

/// One row of the activity record (`GET /api/parley/activity`).
struct ActivityItem: Decodable, Identifiable, Hashable {
    let id: String
    let chatId: String?
    let kind: String
    let title: String
    let body: String
    let createdAt: Double
    let urgent: Bool
    let read: Bool
    let resolved: String?

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        chatId = try? c.decode(String.self, forKey: .chatId)
        kind = (try? c.decode(String.self, forKey: .kind)) ?? "notification"
        let raw = (try? c.decode(String.self, forKey: .body)) ?? ""
        let job = try? c.decode(JobResult.self, forKey: .job)
        let result = kind == "cron" ? Message.splitCron(raw, result: job) : nil
        title = result?.job ?? (try? c.decode(String.self, forKey: .title)) ?? ""
        body = result?.body ?? raw
        createdAt = (try? c.decode(Double.self, forKey: .createdAt)) ?? 0
        urgent = (try? c.decode(Bool.self, forKey: .urgent)) ?? false
        read = (try? c.decode(Bool.self, forKey: .read)) ?? false
        resolved = try? c.decode(String.self, forKey: .resolved)
    }

    enum CodingKeys: String, CodingKey { case id, chatId, kind, title, body, job, createdAt, urgent, read, resolved }

    /// The server sends seconds; older rows may hold milliseconds.
    var created: Date { Date(timeIntervalSince1970: createdAt < 1e10 ? createdAt : createdAt / 1000) }
    var isPendingApproval: Bool { kind == "approval" && resolved == nil }
}

extension ParleyAPI {
    func activity(limit: Int = 100) async throws -> [ActivityItem] {
        struct List: Decodable { let items: [ActivityItem] }
        let (data, status) = await raw("GET", "activity", query: [URLQueryItem(name: "limit", value: String(limit))])
        guard (200..<300).contains(status) else { throw APIError.badStatus(status) }
        return try JSONDecoder().decode(List.self, from: data).items
    }

    /// Record an approval request, so it can be found again (by this or another device) after a restart.
    func recordApproval(_ approval: Approval) async {
        _ = await raw("POST", "activity", json: [
            "id": approval.id, "chat_id": approval.chatID, "kind": "approval", "title": "Approval needed",
            "body": approval.text, "created_at": approval.created.timeIntervalSince1970, "urgent": true, "read": false,
        ])
    }

    func resolveActivity(_ id: String, resolution: String) async {
        _ = await raw("POST", "activity/resolve", json: ["id": id, "resolution": resolution])
    }

    /// Answer a question. Returns false when it has lapsed (answered elsewhere or timed out).
    func answerQuestion(_ id: String, response: String) async -> Bool {
        await raw("POST", "questions/\(id)", json: ["response": response]).status != 404
    }
}
