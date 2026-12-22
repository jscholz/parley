import Foundation
import Observation

/// One event from the proxy's persistent stream (`GET /api/parley/stream`). Only the fields the spike reads.
struct Envelope: Decodable {
    let type: String
    let chatID: String?
    let messageID: String?
    let text: String?
    let toolName: String?
    let liveMetadata: LiveMetadata?
    let completion: LiveMetadata?
    let spoken: [MessageRow]
    let capture: [String: JSONValue]?
    /// Every top-level field as sent, for the envelope kinds that carry more than a chat message does
    /// (documents, questions, approvals). Nested objects are not kept.
    let fields: [String: JSONValue]

    enum CodingKeys: String, CodingKey {
        case liveMetadata = "live_ask"
        case type, text, rows, capture, completion
        case chatID = "chat_id"
        case messageID = "message_id"
        case toolName = "tool_name"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        chatID = try? c.decode(String.self, forKey: .chatID)
        messageID = try? c.decode(String.self, forKey: .messageID)
        text = try? c.decode(String.self, forKey: .text)
        toolName = try? c.decode(String.self, forKey: .toolName)
        liveMetadata = try? c.decode(LiveMetadata.self, forKey: .liveMetadata)
        completion = try? c.decode(LiveMetadata.self, forKey: .completion)
        spoken = type == "live_rows" ? (try? c.decode([SpokenLine].self, forKey: .rows).compactMap(\.row)) ?? [] : []
        capture = try? c.decode([String: JSONValue].self, forKey: .capture)
        fields = (try? decoder.singleValueContainer().decode([String: JSONValue].self)) ?? [:]
    }

    func string(_ key: String) -> String? { fields[key]?.string }
    func number(_ key: String) -> Double? { fields[key]?.number }
    /// True for an event the server is repeating after a reconnect, not one happening now.
    var isReplay: Bool { fields["_replay"]?.bool ?? false }
}

enum LiveEvent {
    case envelope(Envelope)
    /// The connection was re-established and the server could not replay everything missed: refetch what is on screen.
    case gap
}

/// Turns the stream's lines into events. Every frame is `id:` (optional), `event:`, then one `data:` line of JSON,
/// so the data line completes the frame; the blank separator lines are not needed (URLSession's `lines` drops them).
struct SSEParser {
    /// Id of the last completed frame that carried one: where to resume from after a reconnect.
    private(set) var cursor: Int?
    private var pendingID: Int?
    private var eventName = ""

    mutating func consume(_ line: String) -> LiveEvent? {
        if line.hasPrefix("id:") {
            pendingID = Int(line.dropFirst(3).trimmingCharacters(in: .whitespaces))
            return nil
        }
        if line.hasPrefix("event:") {
            eventName = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
            return nil
        }
        guard line.hasPrefix("data:") else { return nil }      // comments (keep-alives), retry hints
        defer { pendingID = nil; eventName = "" }
        if let id = pendingID { cursor = id }
        if eventName == "replay_gap" { return .gap }
        guard let envelope = try? JSONDecoder().decode(Envelope.self, from: Data(line.dropFirst(5).utf8)) else { return nil }
        return .envelope(envelope)
    }
}

/// Reads the server-sent-event stream and reconnects for as long as the task lives.
struct LiveStream {
    let api: ParleyAPI

    func events() -> AsyncStream<LiveEvent> {
        AsyncStream { continuation in
            let task = Task {
                let config = URLSessionConfiguration.default
                config.timeoutIntervalForRequest = 90      // the server sends a keep-alive comment well inside this
                config.timeoutIntervalForResource = .infinity
                let session = URLSession(configuration: config)
                var cursor: Int?
                var failures = 0
                while !Task.isCancelled {
                    do {
                        // First connection: only what happens from now on. Afterwards: resume from the last event seen.
                        let query = cursor.map { [URLQueryItem(name: "last_event_id", value: String($0))] }
                            ?? [URLQueryItem(name: "live_only", value: "1")]
                        var request = URLRequest(url: api.endpoint("stream", query: query))
                        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                        let (bytes, response) = try await session.bytes(for: request)
                        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                        if failures > 0 { continuation.yield(.gap) }
                        failures = 0
                        var parser = SSEParser()
                        for try await line in bytes.lines {
                            if let event = parser.consume(line) { continuation.yield(event) }
                            if let id = parser.cursor { cursor = id }
                        }
                    } catch is CancellationError {
                        break
                    } catch {
                        failures += 1
                    }
                    if cursor == nil { failures = max(failures, 1) }   // nothing to resume from: whatever was missed, refetch
                    try? await Task.sleep(for: .seconds(min(1 << min(failures, 3), 8)))
                }
                continuation.finish()
            }
            continuation.onTermination = { _ in task.cancel() }
        }
    }
}

/// The app's one stream connection, fanned out to whichever transcripts are open.
@MainActor @Observable
final class LiveHub {
    private var listeners: [String: (LiveEvent) -> Void] = [:]
    private var onAnyActivity: (() -> Void)?
    /// Handlers that see every event whatever its chat (documents, questions, approvals).
    private var watchers: [String: (LiveEvent) -> Void] = [:]

    /// Named, so registering again (the view that owns the hub re-appearing) replaces rather than doubles up.
    func watch(_ name: String, _ handler: @escaping (LiveEvent) -> Void) { watchers[name] = handler }
    private var task: Task<Void, Never>?

    func start(api: ParleyAPI, onActivity: @escaping () -> Void) {
        onAnyActivity = onActivity
        guard task == nil else { return }
        task = Task { [weak self] in
            for await event in LiveStream(api: api).events() {
                self?.dispatch(event)
            }
        }
    }

    func listen(chat: String, _ handler: @escaping (LiveEvent) -> Void) { listeners[chat] = handler }
    func stopListening(chat: String) { listeners[chat] = nil }

    private func dispatch(_ event: LiveEvent) {
        watchers.values.forEach { $0(event) }
        switch event {
        case .gap:
            listeners.values.forEach { $0(.gap) }
            onAnyActivity?()
        case .envelope(let envelope):
            if let chat = envelope.chatID { listeners[chat]?(event) }
            if envelope.type == "capture_changed", envelope.string("kind") == "artifact",
               envelope.capture?["kind"]?.string == "live-call" { onAnyActivity?() }
            if ["reply_final", "user_message", "turn_end", "session_changed", "conversation_deleted", "unread_changed", "notification", "pins_changed", "drafts_changed"].contains(envelope.type) { onAnyActivity?() }
        }
    }
}
