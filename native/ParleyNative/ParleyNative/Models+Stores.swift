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
    /// Oldest first, as drawn.
    private(set) var items: [TranscriptItem] = []
    private(set) var hasMore = false
    private(set) var loadingOlder = false
    private(set) var error: String?
    private(set) var loadedOnce = false
    private var rows: [MessageRow] = []
    static let pageSize = 100

    init(chatID: String) {
        self.chatID = chatID
        if let cached = DiskCache.load([MessageRow].self, key: DiskCache.chatKey(chatID)) {
            rows = cached
            items = TranscriptItem.fold(cached)
            hasMore = true
        }
    }

    func refresh(api: ParleyAPI) async {
        do {
            let page = try await api.messages(chat: chatID, limit: Self.pageSize)
            // Keep any older pages already loaded; replace everything from the page's first row onward.
            let firstNew = page.messages.first?.id ?? Int.max
            rows = rows.filter { $0.id < firstNew } + page.messages
            if rows.count == page.messages.count { hasMore = page.hasMore ?? false }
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
        guard hasMore, !loadingOlder, let first = rows.first?.id else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            let page = try await api.messages(chat: chatID, before: first, limit: Self.pageSize)
            let known = Set(rows.map(\.id))
            rows = page.messages.filter { !known.contains($0.id) } + rows
            hasMore = (page.hasMore ?? false) && !page.messages.isEmpty
            rebuild()
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func rebuild() { items = TranscriptItem.fold(rows) }
}
