import Foundation
import Observation

/// The one unread number per chat, shared by the row badges, the Unread chip and the app icon, so they cannot
/// disagree (docs/NOTIFICATIONS.md: one number everywhere).
enum UnreadMath {
    /// A chat's number: its unread messages, a chat marked unread by hand counting as one.
    static func number(unreadCount: Int?, marked: Bool) -> Int { max(unreadCount ?? 0, marked ? 1 : 0) }

    /// A listed chat's number from the store's state (`unread` holds every chat with a number; a count of 0
    /// there means marked by hand).
    static func number(_ chatID: String, unread: Set<String>, counts: [String: Int]) -> Int {
        unread.contains(chatID) ? number(unreadCount: counts[chatID], marked: true) : 0
    }

    /// The Unread chip: the sum of the listed chats' numbers, so it is unread MESSAGES (the icon badge's number,
    /// since the server lists every unread chat), not how many chats have some. A chat listed twice counts once.
    static func lensTotal(_ chatIDs: [String], unread: Set<String>, counts: [String: Int]) -> Int {
        var seen = Set<String>()
        return chatIDs.reduce(0) { total, id in seen.insert(id).inserted ? total + number(id, unread: unread, counts: counts) : total }
    }
}

@MainActor @Observable
final class ChatListStore {
    private(set) var chats: [ChatSummary] = DiskCache.load([ChatSummary].self, key: "chats") ?? []
    /// Pinned chat ids, top first.
    private(set) var pinned: [String] = DiskCache.load([String].self, key: "pinned") ?? []
    private(set) var unread: Set<String> = []
    /// Chats with a meeting recording, and chats with unsent text in the composer (on any device).
    private(set) var meetings: Set<String> = []
    private(set) var drafts: [String: String] = [:]
    /// How many unread messages each unread chat has (0 = marked unread by hand).
    private(set) var unreadCounts: [String: Int] = [:]
    private(set) var error: String?
    private(set) var loadedOnce = false

    func refresh(api: ParleyAPI) async {
        async let pins = try? api.pinnedChats()
        async let unreadChats = try? api.unreadChats()
        do {
            let fresh = try await api.chats()
            chats = fresh
            error = nil
            DiskCache.save(fresh, key: "chats")
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
        if let pins = await pins { pinned = pins; DiskCache.save(pins, key: "pinned") }
        await refreshPins(api: api)
        if let list = await unreadChats { apply(list) }
        async let meetingSet = api.meetingChats()
        async let draftRows = api.drafts()
        let found = await meetingSet
        if !found.isEmpty { meetings = found }
        drafts = await draftRows.filter { !$0.value.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.mapValues(\.text)
        loadedOnce = true
    }

    func refreshUnread(api: ParleyAPI) async {
        if let list = try? await api.unreadChats() { apply(list) }
    }

    private func apply(_ list: [UnreadChat]) {
        let live = list.filter(\.isUnread)
        unread = Set(live.map(\.chatID))
        unreadCounts = Dictionary(live.map { ($0.chatID, $0.unreadCount ?? 0) }, uniquingKeysWith: { first, _ in first })
        badgeTotal = Self.badgeTotal(list)
        onBadgeTotal?(badgeTotal)
    }

    /// The app icon's number: unread messages, a chat marked unread counting as one. The same formula as the
    /// server's badge push and the web app's badge, so all three show the same number.
    private(set) var badgeTotal = 0
    /// Set by the app to put `badgeTotal` on the icon whenever it changes.
    var onBadgeTotal: ((Int) -> Void)?

    static func badgeTotal(_ list: [UnreadChat]) -> Int {
        list.filter(\.isUnread).reduce(0) { $0 + UnreadMath.number(unreadCount: $1.unreadCount, marked: $1.markedUnread ?? false) }
    }

    /// New pins go to the bottom of the pinned list, as on the web.
    func togglePin(_ chatID: String, api: ParleyAPI) async {
        let before = pinned
        pinned = pinned.contains(chatID) ? pinned.filter { $0 != chatID } : pinned + [chatID]
        do { try await api.setPinnedChats(pinned) } catch { pinned = before }
    }

    /// This device's draft for a chat changed: remember it and tell the server.
    func noteDraft(_ chatID: String, text: String, api: ParleyAPI) async {
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { drafts[chatID] = nil } else { drafts[chatID] = text }
        await api.saveDraft(chat: chatID, text: text, device: Self.deviceID)
    }

    /// A stable name for this device in the shared draft record.
    static let deviceID: String = {
        if let saved = UserDefaults.standard.string(forKey: "deviceID") { return saved }
        let fresh = "dev_native_" + String(UUID().uuidString.prefix(8)).lowercased()
        UserDefaults.standard.set(fresh, forKey: "deviceID")
        return fresh
    }()

    /// Every pinned message, in every chat. Pins are stored on the server, so all devices show the same list.
    private(set) var allPins: [PinnedMessage] = []

    func refreshPins(api: ParleyAPI) async {
        if let pins = try? await api.pinnedMessages(chat: nil) { allPins = pins }
    }

    /// Reorder the pinned chats (a drag in the list). `visible` is the pinned section as shown.
    func movePinned(_ visible: [String], from source: IndexSet, to destination: Int, api: ParleyAPI) async {
        var order = visible
        let moving = source.map { order[$0] }
        let before = source.filter { $0 < destination }.count
        for index in source.sorted(by: >) { order.remove(at: index) }
        order.insert(contentsOf: moving, at: destination - before)
        let previous = pinned
        pinned = order + pinned.filter { !order.contains($0) }      // pins whose chat is not listed keep their place at the end
        DiskCache.save(pinned, key: "pinned")
        do { try await api.setPinnedChats(pinned) } catch { pinned = previous }
    }

    /// False (and nothing changed) if the server refused.
    func rename(_ chatID: String, to title: String, api: ParleyAPI) async -> Bool {
        guard (try? await api.renameChat(chatID, title: title)) != nil else { return false }
        await refresh(api: api)
        return true
    }

    func delete(_ chatID: String, api: ParleyAPI) async throws {
        try await api.deleteChat(chatID)
        chats.removeAll { $0.chatID == chatID }
        if pinned.contains(chatID) {
            pinned.removeAll { $0 == chatID }
            try? await api.setPinnedChats(pinned)
        }
        DiskCache.save(chats, key: "chats")
    }

    func markSeen(_ chatID: String, api: ParleyAPI) async {
        guard unread.contains(chatID) else { await api.markSeen(chat: chatID); return }
        unread.remove(chatID)
        await api.markSeen(chat: chatID)
    }

    func markUnread(_ chatID: String, from date: Date? = nil, api: ParleyAPI) async {
        unread.insert(chatID)
        if (try? await api.markUnread(chat: chatID, from: date)) == nil { unread.remove(chatID) }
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
    // A page requested before a line arrived or a card changed can be stale.
    // Replay just the call events received during this read after merging the page.
    private var refreshing = 0
    private var duringRefresh: [Envelope] = []
    private var olderCursor: Int?
    /// True when the rows are a window in the middle of the chat (reached from a search hit or a pin), with newer
    /// rows not loaded. Refreshes and live updates wait until the reader is back at the latest message.
    private(set) var hasNewer = false
    private var newerCursor: Int?
    private var loadingNewer = false
    static let pageSize = 100

    // Live turn, not yet in the saved rows.
    // VERIFY-COMPILE: exercise a meeting hand-over while history refreshes.
    private var meetingRequests: [LiveMetadata] = []
    private var liveReplies: [(id: String, text: String, metadata: LiveMetadata?)] = []
    private var liveTools: [String] = []
    private var working = false
    /// The user message the running turn is answering, taken when the agent starts (turn_start, or its first tool
    /// call or words): it and everything before it show as seen even before any reply is saved. `working` alone is
    /// not enough — it is set the moment a message is sent, and stays set while an earlier turn finishes.
    private var turnFor: String?
    private var turnStarted: Date?
    private var rebuildScheduled = false
    /// Messages sent from this device that are not in the saved rows yet.
    private var pendingSends: [(id: String, text: String, date: Date, files: Int, accepted: Bool)] = []
    /// A fork in progress: waiting for hermes' reply that names the copy.
    private var pendingFork: (undo: Int, title: String, started: Date, done: (String, String, Int) -> Void)?
    /// What the last rewind or fork is doing or why it was refused, for a line above the composer.
    private(set) var notice: String?
    /// True while the agent is in a turn in this chat.
    var turnRunning: Bool { working }
    /// `parley_id`s of the messages pinned in this chat.
    private(set) var pinnedMessages: Set<String> = []
    /// The pinned messages themselves, for the pins list.
    private(set) var pins: [PinnedMessage] = []
    private(set) var sendError: String?

    init(chatID: String) {
        self.chatID = chatID
        if let cached = DiskCache.load([MessageRow].self, key: DiskCache.chatKey(chatID)) {
            rows = TranscriptMerge.unique(cached)
            items = TranscriptItem.fold(rows)
            hasMore = true
        }
    }

    func refresh(api: ParleyAPI) async {
        let start = duringRefresh.count
        refreshing += 1
        defer {
            refreshing -= 1
            if refreshing == 0 { duringRefresh = [] }
        }
        do {
            let page = try await api.messages(chat: chatID, limit: Self.pageSize)
            if hasNewer {
                // Reading a window further back: do not swap it for the newest page.
                loadedOnce = true
                return
            }
            merge(newest: page)
            for event in duringRefresh.dropFirst(start) { applyCallEvent(event) }
            if page.turnActive == true {
                working = true
                if turnStarted == nil { turnStarted = rows.last(where: { !$0.spoken && $0.role == "user" })?.date ?? Date() }
            } else if liveReplies.isEmpty && liveTools.isEmpty {
                working = false
                turnStarted = nil
            }
            rebuild()
            error = nil
            DiskCache.save(Array(rows.suffix(Self.pageSize)), key: DiskCache.chatKey(chatID))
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
            rows = TranscriptMerge.prepended(older: page.messages, to: rows)
            olderCursor = page.firstId ?? page.messages.first?.id
            hasMore = (page.hasMore ?? false) && !page.messages.isEmpty
            rebuild()
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func merge(newest page: MessagePage) {
        let result = TranscriptMerge.merged(existing: rows, newest: page.messages)
        rows = result.rows
        if result.replaced {
            olderCursor = page.firstId ?? rows.first?.id
            hasMore = page.hasMore ?? false
        }
    }

    /// Show the message at once, then hand it to the server. Returns false if it could not be sent (the bubble is
    /// removed again and `sendError` says why), so the composer can give the text back.
    func send(_ text: String, attachments: [OutgoingAttachment] = [], voice: Bool = false, api: ParleyAPI) async -> Bool {
        let id = Self.mintMessageID()
        pendingSends.append((id, text, Date(), attachments.count, false))
        working = true
        sendError = nil
        rebuild()
        do {
            try await api.send(chat: chatID, text: text, messageID: id, attachments: attachments, voice: voice)
            if let i = pendingSends.firstIndex(where: { $0.id == id }) { pendingSends[i].accepted = true; rebuild() }
            return true
        } catch {
            pendingSends.removeAll { $0.id == id }
            working = false
            sendError = "Not sent: \(error.localizedDescription)"
            rebuild()
            return false
        }
    }

    // MARK: Rewind and fork

    /// The chat's rows as hermes will count them: the saved rows plus sends that are not saved yet.
    private var countableRows: [MessageRow] {
        rows + pendingSends.enumerated().map { MessageRow(id: -1 - $0.offset, role: "user", content: $0.element.text, parleyID: $0.element.id) }
    }

    /// How many user turns a rewind to this message would remove (it and every later one); 0 if it cannot be done now.
    func rewindCount(to message: Message) -> Int {
        guard !working, let key = message.key else { return 0 }
        return TurnMath.userTurns(from: key, in: countableRows)
    }

    /// Remove this message and everything after it from the agent's memory of the chat. Returns true once the
    /// command is with the server; the transcript follows when hermes has acted.
    func rewind(to message: Message, api: ParleyAPI) async -> Bool {
        let count = rewindCount(to: message)
        guard count > 0 else {
            notice = working ? "Wait for the agent to finish before rewinding." : "This message is not saved yet."
            return false
        }
        do {
            try await api.send(chat: chatID, text: "/undo \(count)", messageID: Self.mintMessageID())
            notice = nil
            try? await Task.sleep(for: .seconds(1.5))
            await refresh(api: api)
            return true
        } catch {
            notice = "Couldn't rewind: \(error.localizedDescription)"
            return false
        }
    }

    /// Copy the chat and keep it only up to this message. `done` is called with the copy's id, its title and how
    /// many later turns must be undone IN THE COPY. Nothing in this chat is removed.
    func fork(from message: Message, title: String, api: ParleyAPI, done: @escaping (String, String, Int) -> Void) async {
        guard !working else { notice = "Wait for the agent to finish before forking."; return }
        guard pendingFork == nil else { notice = "A fork is already in progress."; return }
        guard let key = message.key, let undo = TurnMath.userTurns(after: key, in: countableRows) else {
            notice = "This message is not saved yet."
            return
        }
        let forkTitle = String(title.prefix(60)) + " (fork)"
        do {
            pendingFork = (undo, forkTitle, Date(), done)
            notice = "Forking… the copy opens shortly."
            try await api.send(chat: chatID, text: "/branch \(forkTitle)", messageID: Self.mintMessageID())
            // hermes answers with a link to the copy; look for it as replies arrive, for up to 30 s.
            for _ in 0..<30 {
                try? await Task.sleep(for: .seconds(1))
                guard pendingFork != nil else { return }
                await refresh(api: api)
                checkForkReply()
            }
            if pendingFork != nil {
                pendingFork = nil
                notice = "No reply to the fork request. If a link appears in the chat, open it from there."
            }
        } catch {
            pendingFork = nil
            notice = "Couldn't fork: \(error.localizedDescription)"
        }
    }

    /// Look for the copy's link in the newest replies (live and saved). Only replies newer than the request count.
    private func checkForkReply() {
        guard let fork = pendingFork else { return }
        let since = fork.started.timeIntervalSince1970 - 2
        let saved = rows.suffix(6).filter { !$0.spoken && $0.role == "assistant" && ($0.timestamp ?? 0) >= since }.map(\.content)
        for text in liveReplies.map(\.text) + saved {
            guard let copy = TurnMath.branchChatID(inReply: text), copy != chatID else { continue }
            pendingFork = nil
            notice = nil
            fork.done(copy, fork.title, fork.undo)
            return
        }
    }

    static func mintMessageID() -> String {
        "umsg_\(Int(Date().timeIntervalSince1970 * 1000))_\(String(UUID().uuidString.prefix(8)).lowercased())"
    }

    func loadPins(api: ParleyAPI) async {
        if let list = try? await api.pinnedMessages(chat: chatID) {
            pins = list
            pinnedMessages = Set(list.map(\.key))
        }
    }

    func togglePin(_ message: Message, role: String, api: ParleyAPI) async {
        guard let key = message.key else { return }
        let wasPinned = pinnedMessages.contains(key)
        if wasPinned {
            pinnedMessages.remove(key)
            pins.removeAll { $0.key == key }
        } else {
            pinnedMessages.insert(key)
            pins.insert(PinnedMessage(chatID: chatID, key: key, role: role, text: message.text, date: message.date,
                                      pinnedAt: Date().timeIntervalSince1970), at: 0)
        }
        do {
            if wasPinned { try await api.unpinMessage(chat: chatID, key: key) }
            else { try await api.pinMessage(chat: chatID, key: key, role: role, text: message.text, date: message.date) }
        } catch {
            await loadPins(api: api)
        }
    }

    /// The drawn row for a pinned message, if that part of the chat is loaded.
    func itemID(forKey key: String) -> Int? {
        for item in items {
            switch item {
            case .user(let m), .assistant(let m), .spoken(let m, _): if m.key == key { return m.id }
            case .artifact(let id, let card, _, _): if card == key { return id }
            default: continue
            }
        }
        return nil
    }

    /// Show the part of the chat around one message (a search hit or a pin that is not in the loaded rows).
    /// Returns false, changing nothing, when the server cannot find it.
    func loadAround(_ key: String, api: ParleyAPI) async -> Bool {
        guard let page = try? await api.messages(chat: chatID, around: key, limit: 80), page.targetFound != false,
              !page.messages.isEmpty else { return false }
        rows = TranscriptMerge.dropTwins(TranscriptMerge.unique(page.messages))
        olderCursor = page.firstId ?? rows.first?.id
        hasMore = page.hasMore ?? false
        hasNewer = page.hasMoreNewer ?? false
        newerCursor = page.lastId ?? rows.last?.id
        loadedOnce = true
        rebuild()
        return true
    }

    /// Read forward from a window: the page after the last row held. Rejoins the live chat when it reaches the end.
    func loadNewer(api: ParleyAPI) async {
        guard hasNewer, !loadingNewer, let cursor = newerCursor else { return }
        loadingNewer = true
        defer { loadingNewer = false }
        guard let page = try? await api.messages(chat: chatID, after: cursor, limit: Self.pageSize) else { return }
        rows = TranscriptMerge.appended(newer: page.messages, to: rows)
        newerCursor = page.lastId ?? page.messages.last?.id ?? cursor
        hasNewer = (page.hasMoreNewer ?? false) && !page.messages.isEmpty
        rebuild()
        if !hasNewer { await refresh(api: api) }
    }

    /// Leave the window and show the newest messages.
    func jumpToLatest(api: ParleyAPI) async {
        hasNewer = false
        rows = []
        rebuild()
        await refresh(api: api)
    }

    /// Apply one stream event for this chat. Saved rows stay the truth: when a turn ends (or the stream had a gap)
    /// the newest page is fetched again and the live overlay is dropped.
    func receive(_ event: LiveEvent, api: ParleyAPI) {
        guard case .envelope(let envelope) = event else {
            Task { await refresh(api: api) }
            return
        }
        if ["turn_start", "typing", "reply_delta", "reply_final", "tool_call"].contains(envelope.type),
           turnStarted == nil || envelope.type == "turn_start" {
            let stamp = envelope.number("timestamp") ?? envelope.number("created_at") ?? envelope.number("ts")
            turnStarted = stamp.map { Date(timeIntervalSince1970: $0 < 1e12 ? $0 : $0 / 1000) } ?? Date()
        }
        switch envelope.type {
        case "turn_start", "typing":
            working = true
            if envelope.type == "turn_start" || turnFor == nil { turnFor = lastUserMessage() }
        case "reply_delta", "reply_final":
            working = envelope.type == "reply_delta" ? true : working
            if turnFor == nil { turnFor = lastUserMessage() }
            if !hasNewer, !envelope.isReplay, let meta = envelope.liveMetadata, meta.meeting == true {
                rememberMeetingRequest(meta)
            }
            let id = envelope.messageID ?? "live"
            if let text = envelope.text, !text.isEmpty {
                if let index = liveReplies.firstIndex(where: { $0.id == id }) {
                    liveReplies[index].text = text
                    if let meta = envelope.liveMetadata { liveReplies[index].metadata = meta }
                } else {
                    liveReplies.append((id, text, envelope.liveMetadata))
                    liveTools = []
                }
            }
        case "doc_show" where envelope.string("capture_kind") == "live-call":
            // Rolling transcript documents do not create extra cards.
            return
        case "live_rows",
             "capture_changed" where envelope.capture?["kind"]?.string == "live-call":
            guard !hasNewer, !envelope.isReplay else { return }
            if refreshing > 0 { duringRefresh.append(envelope) }
            // An updated summary may be the first event after a missed creation.
            // Upsert immediately, then reconcile the window and the durable card key.
            let missed = envelope.string("artifact_cause") == "updated" &&
                envelope.capture?["kind"]?.string == "live-call" &&
                !rows.contains { $0.artifact?.captureID == envelope.capture?["id"]?.string }
            applyCallEvent(envelope)
            if missed { Task { await refresh(api: api) } }
        case "doc_show", "capture_changed":
            // A document was shown or a meeting started, stopped or moved: its card is a row in this chat.
            Task { await refresh(api: api) }
        case "tool_call":
            working = true
            if turnFor == nil { turnFor = lastUserMessage() }
            liveTools.append(envelope.toolName ?? "tool")
        case "turn_end", "error":
            working = false
            Task {
                await refresh(api: api)
                liveReplies = []
                liveTools = []
                working = false
                turnFor = nil
                turnStarted = nil
                rebuild()
            }
            return
        case "user_message", "notification":
            if !hasNewer, !envelope.isReplay, let meta = envelope.liveMetadata, meta.meeting == true {
                rememberMeetingRequest(meta)
            }
            Task { await refresh(api: api) }
            return
        case "pins_changed":
            Task { await loadPins(api: api) }
            return
        default:
            return
        }
        checkForkReply()
        scheduleRebuild()
    }

    private func rememberMeetingRequest(_ meta: LiveMetadata) {
        guard meta.turn != nil, meta.user_message_id != nil else { return }
        if let i = meetingRequests.firstIndex(where: { meta.sameTurn($0) }) {
            if meta.answer != nil { meetingRequests[i] = meta }
        } else {
            meetingRequests.append(meta)
        }
        scheduleRebuild()
    }

    private func applyCallEvent(_ envelope: Envelope) {
        if envelope.type == "live_rows" {
            if let meta = envelope.completion {
                if meta.meeting == true { rememberMeetingRequest(meta) }
                for index in rows.indices where meta.sameTurn(rows[index].liveMetadata) {
                    rows[index].liveMetadata = meta
                }
            }
            TranscriptMerge.insertSpoken(envelope.spoken, into: &rows)
        } else if envelope.string("kind") == "artifact", let capture = envelope.capture,
                  let key = envelope.string("artifact_id") {
            TranscriptMerge.updateCallCard(key: key, capture: capture, cause: envelope.string("artifact_cause"), rows: &rows)
        }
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
        if hasNewer {
            // The live turn belongs at the end of the chat, which is not on screen.
            items = all
            return
        }
        // A reply that has already been saved must not also show as live.
        let saved = Set(rows.suffix(40).filter { !$0.spoken && $0.role == "assistant" }.map { $0.content.trimmingCharacters(in: .whitespacesAndNewlines) })
        // A sent message stays as a pending bubble until its saved row arrives.
        let savedUser = Set(rows.suffix(40).filter { !$0.spoken && $0.role == "user" }.map { TranscriptItem.stripSpeakerPrefix($0.content) })
        let savedKeys = Set(rows.suffix(40).compactMap(\.parleyID))
        pendingSends.removeAll { savedKeys.contains($0.id) || (!$0.text.isEmpty && savedUser.contains($0.text.trimmingCharacters(in: .whitespacesAndNewlines))) }
        var pendingKeys: [Int: String] = [:]
        for (index, pending) in pendingSends.enumerated() {
            pendingKeys[Self.liveID(pending.id, index)] = pending.id
            let note = pending.files == 0 ? "" : (pending.files == 1 ? "📎 1 attachment" : "📎 \(pending.files) attachments")
            let text = [pending.text, note].filter { !$0.isEmpty }.joined(separator: "\n")
            all.append(.user(Message(id: Self.liveID(pending.id, index), key: nil, text: text, date: pending.date, pending: true,
                                     delivery: pending.accepted ? .accepted : .sending)))
        }
        // A spoken line or a document refresh can arrive between the ask and
        // its reply. Keep a single disclosure until history owns the turn.
        meetingRequests.removeAll { meta in
            all.contains { item in
                if case .liveAsk(_, let ask) = item { return meta.sameTurn(ask.metadata) }
                return false
            }
        }
        for meta in meetingRequests {
            guard let key = meta.user_message_id else { continue }
            all.append(.liveAsk(id: Self.liveID(key, 0), ask: LiveAsk("", metadata: meta)))
        }
        var overlay: [TranscriptItem] = []
        for (index, reply) in liveReplies.enumerated() {
            let text = reply.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if let meta = reply.metadata {
                if savedKeys.contains(reply.id) { continue }
                if let at = all.firstIndex(where: { item in
                    if case .liveAsk(_, let ask) = item { return meta.sameTurn(ask.metadata) }
                    return false
                }), case .liveAsk(let id, var ask) = all[at] {
                    if ask.metadata?.answer == nil { ask.readDelegation(text) }
                    all[at] = .liveAsk(id: id, ask: ask)
                    if ask.meeting || ask.metadata?.kind == "check" { continue }
                }
                if meta.kind == "check" || meta.meeting == true { continue }
            } else {
                if saved.contains(text) { continue }
                if TranscriptItem.foldVerification(text, into: &all) { continue }
            }
            overlay.append(.assistant(Message(id: Self.liveID(reply.id, index), key: nil, text: text, date: nil, pending: true)))
        }
        if !liveTools.isEmpty {
            let steps = liveTools.enumerated().map { ToolStep(id: -1000 - $0.offset, name: $0.element) }
            if !TranscriptItem.foldTools(steps, into: &all, streaming: true) {
                overlay.append(.tools(id: -2, steps: steps))
            }
        }
        if working { overlay.append(.working(id: -1)) }
        // Speech continues while ask_agent runs. Keep that turn together at
        // its start, even when late finals arrive between successive deltas.
        let anchor = turnStarted ?? pendingSends.last?.date ?? .distantFuture
        let insertion = all.firstIndex { item in
            if case .spoken(let line, _) = item, let time = line.date { return time > anchor }
            return false
        } ?? all.endIndex
        all.insert(contentsOf: overlay, at: insertion)
        if let turnFor { Self.markSeen(through: turnFor, in: &all, pendingKeys: pendingKeys) }
        items = all
    }

    /// The newest user message on screen: a send still in flight, else the newest saved one.
    private func lastUserMessage() -> String? {
        if let pending = pendingSends.last { return pending.id }
        guard let row = rows.last(where: { !$0.spoken && $0.role == "user" && $0.origin == nil }) else { return nil }
        return row.parleyID ?? "row:\(row.id)"
    }

    /// The agent has started on `target`: show it, and every user message before it, as seen.
    nonisolated static func markSeen(through target: String, in items: inout [TranscriptItem], pendingKeys: [Int: String]) {
        guard let at = items.lastIndex(where: { item in
            guard case .user(let m) = item else { return false }
            return m.key == target || "row:\(m.id)" == target || pendingKeys[m.id] == target
        }) else { return }
        for i in items.indices where i <= at {
            if case .user(var m) = items[i], m.delivery != .seen, m.delivery != nil {
                m.delivery = .seen
                items[i] = .user(m)
            }
        }
    }

    /// Saved rows have positive ids; live pieces get stable negative ones.
    private static func liveID(_ messageID: String, _ index: Int) -> Int {
        var hash = 5381
        for byte in messageID.utf8 { hash = (hash &* 33) ^ Int(byte) }
        return -(abs(hash % 1_000_000_000) + 10 + index)
    }
}
