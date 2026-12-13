import Foundation
import Observation

@MainActor @Observable
final class ChatListStore {
    private(set) var chats: [ChatSummary] = DiskCache.load([ChatSummary].self, key: "chats") ?? []
    private(set) var error: String?
    private(set) var loadedOnce = false

    func refresh(api: ParleyAPI) async {
        do {
            let fresh = try await api.chats()
            chats = fresh
            error = nil
            DiskCache.save(fresh, key: "chats")
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
        loadedOnce = true
    }
}

@MainActor @Observable
final class TranscriptStore {
    let chatID: String
    /// Oldest first, as drawn: the saved rows, then whatever the agent is producing right now.
    private(set) var items: [TranscriptItem] = []
    private(set) var hasMore = false
    private(set) var loadingOlder = false
    private(set) var error: String?
    private(set) var loadedOnce = false
    private var rows: [MessageRow] = []
    private var olderCursor: Int?
    static let pageSize = 100

    // Live turn, not yet in the saved rows.
    private var liveReplies: [(id: String, text: String)] = []
    private var liveTools: [String] = []
    private var working = false
    private var rebuildScheduled = false
    /// Messages sent from this device that are not in the saved rows yet.
    private var pendingSends: [(id: String, text: String, date: Date)] = []
    private(set) var sendError: String?

    init(chatID: String) {
        self.chatID = chatID
        if let cached = DiskCache.load([MessageRow].self, key: DiskCache.chatKey(chatID)) {
            rows = Self.unique(cached)
            items = TranscriptItem.fold(rows)
            hasMore = true
        }
    }

    func refresh(api: ParleyAPI) async {
        do {
            let page = try await api.messages(chat: chatID, limit: Self.pageSize)
            merge(newest: page)
            if page.turnActive == true { working = true } else if liveReplies.isEmpty && liveTools.isEmpty { working = false }
            rebuild()
            error = nil
            DiskCache.save(Array(page.messages), key: DiskCache.chatKey(chatID))
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
        loadedOnce = true
    }

    func loadOlder(api: ParleyAPI) async {
        guard hasMore, !loadingOlder, let first = olderCursor ?? rows.first?.id else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            let page = try await api.messages(chat: chatID, before: first, limit: Self.pageSize)
            let known = Set(rows.map(\.id))
            rows = Self.unique(page.messages.filter { !known.contains($0.id) }) + rows
            olderCursor = page.firstId ?? page.messages.first?.id
            hasMore = (page.hasMore ?? false) && !page.messages.isEmpty
            rebuild()
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }

    /// Put the newest page under whatever older pages are loaded. Rows are matched by id, never compared by id:
    /// ids are not in order. If the page no longer overlaps what we hold (more than a page arrived meanwhile),
    /// start again from the page alone rather than leave a hole in the middle.
    private func merge(newest page: MessagePage) {
        let fresh = Self.unique(page.messages)
        let freshIDs = Set(fresh.map(\.id))
        if let overlap = rows.firstIndex(where: { freshIDs.contains($0.id) }), overlap > 0 {
            rows = Array(rows[..<overlap]) + fresh
        } else {
            rows = fresh
            olderCursor = page.firstId ?? fresh.first?.id
            hasMore = page.hasMore ?? false
        }
    }

    private static func unique(_ rows: [MessageRow]) -> [MessageRow] {
        var seen = Set<Int>()
        return rows.filter { seen.insert($0.id).inserted }
    }

    /// Show the message at once, then hand it to the server. Returns false if it could not be sent (the bubble is
    /// removed again and `sendError` says why), so the composer can give the text back.
    func send(_ text: String, api: ParleyAPI) async -> Bool {
        let id = "umsg_\(Int(Date().timeIntervalSince1970 * 1000))_\(String(UUID().uuidString.prefix(8)).lowercased())"
        pendingSends.append((id, text, Date()))
        working = true
        sendError = nil
        rebuild()
        do {
            try await api.send(chat: chatID, text: text, messageID: id)
            return true
        } catch {
            pendingSends.removeAll { $0.id == id }
            working = false
            sendError = error.localizedDescription
            rebuild()
            return false
        }
    }

    /// Apply one stream event for this chat. Saved rows stay the truth: when a turn ends (or the stream had a gap)
    /// the newest page is fetched again and the live overlay is dropped.
    func receive(_ event: LiveEvent, api: ParleyAPI) {
        guard case .envelope(let envelope) = event else {
            Task { await refresh(api: api) }
            return
        }
        switch envelope.type {
        case "turn_start", "typing":
            working = true
        case "reply_delta", "reply_final":
            working = envelope.type == "reply_delta" ? true : working
            let id = envelope.messageID ?? "live"
            if let text = envelope.text, !text.isEmpty {
                if let index = liveReplies.firstIndex(where: { $0.id == id }) {
                    liveReplies[index].text = text
                } else {
                    liveReplies.append((id, text))
                    liveTools = []
                }
            }
        case "tool_call":
            working = true
            liveTools.append(envelope.toolName ?? "tool")
        case "turn_end", "error":
            working = false
            Task {
                await refresh(api: api)
                liveReplies = []
                liveTools = []
                working = false
                rebuild()
            }
            return
        case "user_message":
            Task { await refresh(api: api) }
            return
        default:
            return
        }
        scheduleRebuild()
    }

    /// Streamed text arrives many times a second; redraw at most about twenty times a second.
    private func scheduleRebuild() {
        guard !rebuildScheduled else { return }
        rebuildScheduled = true
        Task {
            try? await Task.sleep(for: .milliseconds(50))
            rebuildScheduled = false
            rebuild()
        }
    }

    private func rebuild() {
        var all = TranscriptItem.fold(rows)
        // A reply that has already been saved must not also show as live.
        let saved = Set(rows.suffix(40).filter { $0.role == "assistant" }.map { $0.content.trimmingCharacters(in: .whitespacesAndNewlines) })
        // A sent message stays as a pending bubble until its saved row arrives.
        let savedUser = Set(rows.suffix(40).filter { $0.role == "user" }.map { TranscriptItem.stripSpeakerPrefix($0.content) })
        pendingSends.removeAll { savedUser.contains($0.text.trimmingCharacters(in: .whitespacesAndNewlines)) }
        for (index, pending) in pendingSends.enumerated() {
            all.append(.user(id: Self.liveID(pending.id, index), text: pending.text, date: pending.date))
        }
        for (index, reply) in liveReplies.enumerated() {
            let text = reply.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if saved.contains(text) { continue }
            all.append(.assistant(id: Self.liveID(reply.id, index), text: text))
        }
        if !liveTools.isEmpty { all.append(.tools(id: -2, names: liveTools)) }
        if working { all.append(.working(id: -1)) }
        items = all
    }

    /// Saved rows have positive ids; live pieces get stable negative ones.
    private static func liveID(_ messageID: String, _ index: Int) -> Int {
        var hash = 5381
        for byte in messageID.utf8 { hash = (hash &* 33) ^ Int(byte) }
        return -(abs(hash % 1_000_000_000) + 10 + index)
    }
}
