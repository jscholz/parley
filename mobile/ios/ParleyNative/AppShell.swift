import MarkdownUI
import SwiftUI
import UserNotifications

/// Where the app can be: the chat list is the root, and one chat is pushed on top of it.
enum ChatRoute: Hashable {
    case saved(ChatSummary)
    /// A chat that has not been sent to yet, with its client-minted id.
    case fresh(String)

    var chatID: String {
        switch self {
        case .saved(let chat): return chat.chatID
        case .fresh(let id): return id
        }
    }
}

/// The app's frame: the chat list is a full page, a chat slides in over it, and swiping from the left edge goes
/// back. The app opens on a new chat (the list is one swipe behind it), so a quick question needs no navigation.
/// Everything that is not chat sits behind "More".
struct AppShell: View {
    let api: ParleyAPI
    @State private var chats = ChatListStore()
    @State private var hub = LiveHub()
    @State private var audio = AudioServices()
    @State private var path: [ChatRoute] = UserDefaults.standard.bool(forKey: "drawer") ? [] : [.fresh(AppShell.mintChatID())]
    @State private var showMore = UserDefaults.standard.bool(forKey: "more")
    @State private var infoFor: ChatSummary?
    @State private var showPins = false
    @State private var shelfTab = ShelfTab(rawValue: UserDefaults.standard.string(forKey: "shelf") ?? "") ?? .documents
    /// The screen "More" opens on, when it is opened for one in particular.
    /// Test hook: `-more YES -moreScreen tasks` opens More on one screen.
    @State private var moreStart: MoreSheet.Screen? = MoreSheet.Screen(rawValue: UserDefaults.standard.string(forKey: "moreScreen") ?? "")
    @State private var attention = AttentionCenter()
    @State private var docs = DocShelfStore(device: ChatListStore.deviceID)
    @State private var showAttention = false
    /// The controls for the meeting being recorded (from the pill).
    @State private var showRecording = false
    /// A document opened from the "new document" bar.
    @State private var readingDoc: ShelfDoc?
    /// A pinned message to scroll to once its chat is on screen.
    @State private var jumpKey: String?
    @AppStorage("agentName") private var configuredAgent = ""
    private var agentLabel: String { agentName(configuredAgent) }
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        // VERIFY-COMPILE: Check navigation, rotation and changing recording rows on iPhone.
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                // While a meeting is being recorded this shows on every screen; it opens the Meetings screen.
                RecordingPill(recorder: MeetingRecorder.shared, open: { showRecording = true }, read: { readingDoc = $0 })
                AttentionBar(center: attention, api: api, chatTitle: chatTitle) { showAttention = true }
                FreshDocumentBar(store: docs) { doc in docs.dismissFresh(); readingDoc = doc }
            }
            .animation(.snappy, value: attention.count)
            .animation(.snappy, value: MeetingRecorder.shared.phase)
            .animation(.snappy, value: docs.fresh)
            // No .clipped() here: it cut the navigation stack off at the safe area, leaving the window's black
            // showing behind the status bar and the home indicator.
            navigation
        }
        .background(Theme.Colors.bg.ignoresSafeArea())
        .environment(docs)
        .environment(audio.call)
    }

    // Only the frontmost host may mount the camera preview layer.
    private var presenceInNavigation: Bool { !showMore && !showRecording }

    private var navigation: some View {
        NavigationStack(path: $path) {
            ChatListPage(chats: chats.chats, pinned: chats.pinned, unread: chats.unread, unreadCounts: chats.unreadCounts, agentLabel: agentLabel,
                         onTogglePin: { chat in Task { await chats.togglePin(chat.chatID, api: api) } },
                         pinCount: chats.allPins.count,
                         onInfo: { chat in infoFor = chat },
                         onMovePinned: { visible, source, destination in
                             Task { await chats.movePinned(visible, from: source, to: destination, api: api) }
                         },
                         onPins: { showPins = true },
                         searchServer: { query in (try? await api.search(query)) ?? SearchResults() },
                         meetings: chats.meetings, drafts: chats.drafts, waiting: attention.waitingChats,
                         onOpenHit: { chatID, key, title in
                             // Open at once, even for a chat too old to be in the list; the chat screen shows its
                             // spinner and then scrolls to the message.
                             jumpKey = key
                             open(.saved(chats.chats.first { $0.chatID == chatID }
                                 ?? ChatSummary(chatID: chatID, source: "parley", title: title, messageCount: nil, lastActiveAt: nil, firstUserMessage: nil)))
                         },
                         onSelect: { chat in open(.saved(chat)) },
                         onNew: { open(.fresh(AppShell.mintChatID())) },
                         onOpenDraft: { chatID in open(.fresh(chatID)) },
                         onMore: { showMore = true },
                         onRefresh: { await chats.refresh(api: api) }, showPresence: path.isEmpty && presenceInNavigation)
                .toolbar(.hidden, for: .navigationBar)
                .navigationDestination(for: ChatRoute.self) { route in
                    ChatScreen(api: api, hub: hub, route: route, agentLabel: agentLabel, chats: chats, audio: audio, jumpKey: $jumpKey,
                               showPresence: presenceInNavigation && path.last?.chatID == route.chatID,
                               onShowPins: { showPins = true },
                               onForked: { original, copy, title, undo in
                                   // Open the copy, then trim it. The undo is sent ONLY to the copy, never to the chat forked from.
                                   guard copy != original else { return }
                                   path = [.saved(ChatSummary(chatID: copy, source: "parley", title: title, messageCount: nil,
                                                              lastActiveAt: nil, firstUserMessage: nil))]
                                   Task {
                                       if undo > 0 {
                                           try? await api.send(chat: copy, text: "/undo \(undo)",
                                                               messageID: "umsg_\(Int(Date().timeIntervalSince1970 * 1000))_fork")
                                       }
                                       await chats.refresh(api: api)
                                   }
                               }) {
                        // "New chat" from inside a chat replaces it, so back still lands on the list.
                        path = [.fresh(AppShell.mintChatID())]
                    }
                    .id(route.chatID)
                    .environment(attention)
                }
        }
        .tint(Theme.Colors.text)   // bar icons are neutral; green is kept for send, links and selection
        .background(Theme.Colors.bg)
        .sheet(isPresented: $showMore, onDismiss: {
            Task { await audio.loadSettings(api: api) }
            Task { await MeetingRecorder.shared.agent.loadSpeakMode(api: api) }
        }) {
            MoreSheet(api: api, docs: docs, chatTitle: chatTitle, attention: attention, startAt: moreStart) { chatID, title in
                showMore = false
                openChat(chatID, title: title)
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let reason = audio.player.refusal {
                HStack {
                    Text(reason).font(Theme.Fonts.small)
                    Spacer()
                    Button("Dismiss") { audio.player.refusal = nil }
                }
                .padding(Theme.Space.md).background(Theme.Colors.surface)
            }
            if audio.call.isActive && !audio.call.realtimeActive && audio.call.chatID != path.last?.chatID {
                CallBar(call: audio.call).background(Theme.Colors.surface)
            } else if path.isEmpty, let message = audio.call.error {
                HStack {
                    Text(message).font(Theme.Fonts.small)
                    Spacer()
                    Button("Dismiss") { audio.call.dismissError() }
                }
                .padding(Theme.Space.md).background(Theme.Colors.surface)
            }
        }
        .sheet(isPresented: $showRecording) {
            RecordingSheet(recorder: MeetingRecorder.shared)
                .overlay { PresenceOverlay(call: audio.call) }
                .modifier(PocketLockCover())
        }
        .sheet(isPresented: $showAttention) {
            AttentionSheet(center: attention, api: api, chatTitle: chatTitle) { chatID in
                showAttention = false
                if path.last?.chatID != chatID { openChat(chatID, title: chatTitle(chatID)) }
            }
        }
        .sheet(item: $readingDoc) { doc in
            NavigationStack {
                DocumentReader(doc: doc, store: docs, api: api)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { readingDoc = nil } } }
            }
            .tint(Theme.Colors.accent)
        }
        .onChange(of: showMore) { _, shown in if !shown { moreStart = nil } }
        // A document card was tapped in a chat.
        .onChange(of: DocOpener.shared.request) { _, doc in
            guard let doc else { return }
            DocOpener.shared.taken()
            readingDoc = doc
        }
        // "Show in chat" from a document: close whatever is over the chats, open the chat, land on the card.
        .onChange(of: DocOpener.shared.jump) { _, jump in
            guard let jump else { return }
            DocOpener.shared.taken()
            readingDoc = nil
            showPins = false
            showMore = false
            jumpKey = jump.key
            openChat(jump.chat, title: jump.title)
        }
        // A tapped notification opens its chat.
        .onChange(of: PushRouter.shared.openChatID) { _, chatID in
            guard let chatID else { return }
            PushRouter.shared.openChatID = nil
            let chat = chats.chats.first { $0.chatID == chatID }
                ?? ChatSummary(chatID: chatID, source: "parley", title: nil, messageCount: nil, lastActiveAt: nil, firstUserMessage: nil)
            showPins = false
            showMore = false
            path = [.saved(chat)]
        }
        .onChange(of: path) { _, new in PushRouter.shared.visibleChatID = new.last?.chatID }
        .onDisappear { audio.call.hangUp() }
        .onChange(of: audio.player.playingID) { _, id in
            if id == nil { audio.call.playbackEnded() }
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .background:
                MeetingRecorder.shared.camera.handle(.background)
                audio.call.camera.handle(.background)
            case .active:
                MeetingRecorder.shared.camera.handle(.active)
                audio.call.camera.handle(.active)
            default: break
            }
            if phase == .active {
                Task { await chats.refresh(api: api) }
                // Vocabulary and reading voice can change on another device.
                Task { await audio.loadSettings(api: api) }
                Task { await attention.recover(api: api) }
                Task { await docs.refresh(api: api) }
            }
        }
        .sheet(isPresented: $showPins) { shelfSheet }
        .sheet(item: $infoFor) { chat in
            ChatInfoSheet(chat: chat, api: api, pinned: chats.pinned.contains(chat.chatID)) { title in
                await chats.rename(chat.chatID, to: title, api: api)
            } delete: {
                try await chats.delete(chat.chatID, api: api)
                if path.last?.chatID == chat.chatID { path = [] }
            }
        }
        .task {
            StallWatch.shared.report(to: api.base)
            hub.start(api: api) { [chats, api] in Task { await chats.refresh(api: api) } }
            MeetingRecorder.shared.attach(api: api)
            // The icon shows the server's unread total whenever the app has it, so it cannot drift from the web
            // badge between badge pushes.
            chats.onBadgeTotal = { total in UNUserNotificationCenter.current().setBadgeCount(total) }
            hub.watch("turn-based") { [audio] event in
                audio.call.chatEvent(event, player: audio.player, voice: audio.voice)
            }
            hub.watch("attention+docs") { [attention, docs, api] event in
                attention.receive(event, api: api)
                docs.receive(event, api: api)
            }
            Task { await attention.recover(api: api) }
            Task { await docs.refresh(api: api) }
            // Not awaited: the permission question must not hold up loading the chats behind it.
            if !UserDefaults.standard.bool(forKey: "skipPush") { Task { await PushRouter.shared.enable() } }
            await audio.loadSettings(api: api)
            await chats.refresh(api: api)
            // Test hook: `-jumpChat <chat id> -jumpKey <message id>` opens a chat at one message, as a search hit does.
            if let chat = UserDefaults.standard.string(forKey: "jumpChat"), let key = UserDefaults.standard.string(forKey: "jumpKey") {
                jumpKey = key
                path = [.saved(ChatSummary(chatID: chat, source: "parley", title: "Search hit", messageCount: nil, lastActiveAt: nil, firstUserMessage: nil))]
            }
            if UserDefaults.standard.string(forKey: "shelf") != nil { showPins = true }
            // Test hook: `-openMeeting <capture id>` opens that meeting's transcript in the reader.
            if let capture = UserDefaults.standard.string(forKey: "openMeeting") {
                readingDoc = ShelfDoc(id: "meeting-" + capture, title: "Meeting", format: "markdown", source: "capture", captureId: capture,
                                      updatedAt: Date().timeIntervalSince1970 * 1000)
            }
            // Test hook: `-openChat <n>` on launch opens the n-th chat, so a build can be checked without taps.
            if let n = Int(UserDefaults.standard.string(forKey: "openChat") ?? ""), chats.chats.indices.contains(n),
               !UserDefaults.standard.bool(forKey: "drawer") {
                path = [.saved(chats.chats[n])]
            }
        }
        .modifier(PocketLockCover(enabled: presenceInNavigation))
        .onReceive(NotificationCenter.default.publisher(for: .meetingDeleted)) { event in
            if let id = event.object as? String { docs.discardMeeting(id) }
        }
    }

    /// Documents, pinned messages and activity, behind the tray icon.
    private var shelfSheet: some View {
    ShelfSheet(tab: $shelfTab, docCount: docs.shelf.docs.count, pinCount: chats.allPins.count) {
        NavigationStack {
            DocumentsScreen(store: docs, api: api) { chatID, title in
                showPins = false
                openChat(chatID, title: title)
            }
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showPins = false } } }
        }
    } pins: {
        PinsSheet(pins: chats.allPins, currentChat: path.last?.chatID,
                  title: { id in chats.chats.first { $0.chatID == id }?.displayTitle ?? "Another chat" },
                  api: api) { pin in
            // Go to the message: open its chat if needed, then scroll to it once it is loaded.
            showPins = false
            jumpKey = pin.key
            if path.last?.chatID != pin.chatID, let chat = chats.chats.first(where: { $0.chatID == pin.chatID }) {
                path = [.saved(chat)]
            }
        } unpin: { pin in
            Task {
                try? await api.unpinMessage(chat: pin.chatID, key: pin.key)
                await chats.refreshPins(api: api)
            }
        }
    } activity: {
        NavigationStack {
            ActivityScreen(api: api, chatTitle: chatTitle, attention: attention) { chatID, title in
                showPins = false
                openChat(chatID, title: title)
            }
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { showPins = false } } }
        }
    }
    .tint(Theme.Colors.accent)
    .task { await chats.refreshPins(api: api) }
    }

    private var chatTitle: (String) -> String {
        { id in chats.chats.first { $0.chatID == id }?.displayTitle ?? "Chat" }
    }

    private func openChat(_ chatID: String, title: String) {
        path = [.saved(chats.chats.first { $0.chatID == chatID }
            ?? ChatSummary(chatID: chatID, source: "parley", title: title, messageCount: nil, lastActiveAt: nil, firstUserMessage: nil))]
    }

    private func open(_ route: ChatRoute) {
        Haptics.tap(.soft)
        path = [route]
    }

    /// Chat ids are minted by the client, in the same form the web app uses.
    static func mintChatID() -> String { "parley:" + UUID().uuidString.lowercased() }
}

struct ChatHeaderButtons: View {
    let onPins: () -> Void
    let onNew: () -> Void
    var newChatDisabled = false

    var body: some View {
        HStack {
            Button("Documents, pins and activity", systemImage: "tray.full", action: onPins)
                .padding(.trailing, Theme.Space.md)
            Button("New chat", systemImage: "square.and.pencil", action: onNew)
                .disabled(newChatDisabled)
        }
        .labelStyle(.iconOnly).font(.title3).tint(Theme.Colors.text)
    }
}

/// The chat list, newest activity first.
struct ChatListPage: View {
    let chats: [ChatSummary]
    var pinned: [String] = []
    var unread: Set<String> = []
    var unreadCounts: [String: Int] = [:]
    let agentLabel: String
    var onTogglePin: (ChatSummary) -> Void = { _ in }
    var pinCount = 0
    var onInfo: (ChatSummary) -> Void = { _ in }
    var onMovePinned: ([String], IndexSet, Int) -> Void = { _, _, _ in }
    var onPins: () -> Void = {}
    var searchServer: (String) async -> SearchResults = { _ in SearchResults() }
    var meetings: Set<String> = []
    /// Unsent composer text per chat (all devices), including chats that have not been sent yet.
    var drafts: [String: String] = [:]
    /// Chats (bare ids) whose agent is waiting on an answer.
    var waiting: Set<String> = []
    var onOpenHit: (String, String?, String) -> Void = { _, _, _ in }
    let onSelect: (ChatSummary) -> Void
    let onNew: () -> Void
    /// Open a chat that so far exists only as a draft (never sent).
    var onOpenDraft: (String) -> Void = { _ in }
    let onMore: () -> Void
    let onRefresh: () async -> Void
    let showPresence: Bool
    @Environment(CallSession.self) private var call
    @State private var search = UserDefaults.standard.string(forKey: "search") ?? ""      // `-search <text>`: screenshot hook
    @State private var results: SearchResults?
    @State private var filter: ChatFilter = .all
    @State private var editMode: EditMode = .inactive
    @FocusState private var searching: Bool

    private var visible: [ChatSummary] {
        let q = search.trimmingCharacters(in: .whitespaces)
        return q.isEmpty ? chats : chats.filter { $0.displayTitle.localizedCaseInsensitiveContains(q) }
    }

    private var filtered: [ChatSummary] {
        switch filter {
        case .all: return chats
        case .meetings: return chats.filter { meetings.contains($0.chatID) }
        case .unread: return chats.filter { unread.contains($0.chatID) }
        case .drafts: return chats.filter { drafts[$0.chatID] != nil }
        }
    }

    /// Chats started on some device but never sent: they exist only as a draft, so the server's list does not have
    /// them. Shown at the top, newest first by id order, under "Not sent yet" (2026-12-17).
    private var draftOnly: [(id: String, text: String)] {
        let known = Set(chats.map(\.chatID))
        return drafts.filter { !known.contains($0.key) && !$0.value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .map { (id: $0.key, text: $0.value) }.sorted { $0.id < $1.id }
    }
    private var sections: [ChatSection] { ChatSection.group(filtered, pinned: pinned, now: Date()) }
    private var query: String { search.trimmingCharacters(in: .whitespaces) }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Image("ParleyMark").resizable().scaledToFit().frame(width: 26, height: 26).foregroundStyle(Theme.Colors.accent)
                Text("Parley").font(.system(.title2, design: .serif).weight(.semibold))
                Spacer()
                if call.realtimeActive {
                    CallMuteButton(call: call)
                    CallButton(call: call, start: {})
                }
                ChatHeaderButtons(onPins: onPins, onNew: onNew)
            }
            .padding(.horizontal, Theme.Space.lg)
            .padding(.top, Theme.Space.sm)

            HStack(spacing: Theme.Space.sm) {
                Image(systemName: "magnifyingglass").foregroundStyle(Theme.Colors.textSecondary)
                TextField("Search chats and messages", text: $search)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .focused($searching)
                    .onSubmit { searching = false }
                if !search.isEmpty {
                    Button { search = ""; results = nil } label: {
                        Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.Colors.textSecondary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search")
                }
            }
            .font(Theme.Fonts.small)
            .padding(.horizontal, Theme.Space.md)
            .padding(.vertical, 9)
            .background(Theme.Colors.surfaceRaised, in: Capsule())
            .padding(.horizontal, Theme.Space.lg)
            .padding(.vertical, Theme.Space.md)

            if query.isEmpty {
                // The same four views as the web sidebar; order inside each is unchanged (recency, pinned first).
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: Theme.Space.sm) {
                        FilterChip(title: "All", count: 0, on: filter == .all) { filter = .all }
                        FilterChip(title: "Meetings", count: 0, on: filter == .meetings) { filter = .meetings }
                        // The same number as the app icon's badge: unread messages, not chats that have some.
                        FilterChip(title: "Unread", count: chats.filter { unread.contains($0.chatID) }.reduce(0) { $0 + max(unreadCounts[$1.chatID] ?? 1, 1) },
                                   on: filter == .unread) { filter = .unread }
                        FilterChip(title: "Drafts", count: chats.filter { drafts[$0.chatID] != nil }.count + draftOnly.count, on: filter == .drafts) { filter = .drafts }
                    }
                    .padding(.horizontal, Theme.Space.lg)
                }
                .padding(.bottom, Theme.Space.xs)
            }
            Group {
            if !query.isEmpty {
                SearchResultsList(titleMatches: visible, results: results, query: query,
                                  openChat: { chat in searching = false; onSelect(chat) },
                                  openHit: { chatID, key, title in searching = false; onOpenHit(chatID, key, title) })
            } else {
            List {
                if filter == .all || filter == .drafts, !draftOnly.isEmpty {
                    Section {
                        ForEach(draftOnly, id: \.id) { item in
                            Button { searching = false; onOpenDraft(item.id) } label: {
                                ChatRowLabel(chat: ChatSummary(chatID: item.id, source: "parley", title: "New chat", messageCount: nil, lastActiveAt: nil, firstUserMessage: nil),
                                             pinned: false, unread: false, unreadCount: 0, draft: item.text)
                            }
                            .buttonStyle(.plain)
                            .listRowInsets(EdgeInsets(top: 2, leading: Theme.Space.sm, bottom: 2, trailing: Theme.Space.sm))
                            .listRowSeparator(.hidden)
                            .listRowBackground(Color.clear)
                        }
                    } header: {
                        Text("Not sent yet").font(Theme.Fonts.caption.weight(.semibold)).foregroundStyle(Theme.Colors.textSecondary).textCase(nil)
                    }
                    .listSectionSeparator(.hidden)
                }
                ForEach(sections) { section in
                    Section {
                        ForEach(section.chats) { chat in
                            let isPinned = pinned.contains(chat.chatID)
                            let isUnread = unread.contains(chat.chatID)
                            Button { searching = false; onSelect(chat) } label: {
                                ChatRowLabel(chat: chat, pinned: isPinned, unread: isUnread, unreadCount: unreadCounts[chat.chatID] ?? 0,
                                             waiting: waiting.contains(AttentionCenter.bare(chat.chatID)), draft: drafts[chat.chatID])
                            }
                            .buttonStyle(.plain)
                            .listRowInsets(EdgeInsets(top: 2, leading: Theme.Space.sm, bottom: 2, trailing: Theme.Space.sm))
                            .listRowSeparator(.hidden)
                            // Pinned chats look like any other row; the "Pinned" section is what marks them
                            // (as in Claude and ChatGPT), and the right edge stays free for the unread count.
                            .listRowBackground(Color.clear)
                            // As in WhatsApp: swipe right for Pin (greyed when already pinned); swipe left for More,
                            // and Unpin on a pinned chat. Long-press is left free for dragging pinned chats into order.
                            .swipeActions(edge: .leading, allowsFullSwipe: !isPinned) {
                                Button("Pin", systemImage: "pin") { onTogglePin(chat) }
                                    .tint(isPinned ? Color.gray.opacity(0.4) : Theme.Colors.accent)
                                    .disabled(isPinned)
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                if isPinned {
                                    Button("Unpin", systemImage: "pin.slash") { onTogglePin(chat) }.tint(Theme.Colors.accent)
                                }
                                Button("More", systemImage: "ellipsis") { onInfo(chat) }.tint(Color(.systemGray3))
                            }
                        }
                        .onMove(perform: section.title == "Pinned" && filter == .all
                            ? { source, destination in onMovePinned(section.chats.map(\.chatID), source, destination) } : nil)
                    } header: {
                        HStack {
                            Text(section.title)
                                .font(Theme.Fonts.caption.weight(.semibold))
                                .foregroundStyle(Theme.Colors.textSecondary)
                            Spacer()
                            if section.title == "Pinned", section.chats.count > 1 {
                                // Says that pinned chats can be put in order; long-press and drag works without it too.
                                Button(editMode == .active ? "Done" : "Reorder") {
                                    withAnimation { editMode = editMode == .active ? .inactive : .active }
                                }
                                .font(Theme.Fonts.caption.weight(.semibold))
                                .tint(Theme.Colors.accent)
                            }
                        }
                        .textCase(nil)
                    }
                    .listSectionSeparator(.hidden)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .background(Theme.Colors.bg)
            .overlay {
                if sections.isEmpty, filter != .all, !(filter == .drafts && !draftOnly.isEmpty) {
                    ContentUnavailableView(filter == .meetings ? "No chats with recordings" : filter == .unread ? "Nothing unread" : "No drafts",
                                           systemImage: filter == .meetings ? "waveform" : filter == .unread ? "checkmark.circle" : "square.and.pencil")
                }
            }
            .environment(\.editMode, $editMode)
            .scrollDismissesKeyboard(.immediately)
            .refreshable { await onRefresh() }
            }
            }
            .overlay { if showPresence { PresenceOverlay(call: call) } }

            Button(action: onMore) {
                HStack(spacing: Theme.Space.md) {
                    Text(String(agentLabel.prefix(1)).uppercased())
                        .font(Theme.Fonts.small.weight(.semibold))
                        .frame(width: 32, height: 32)
                        .background(Theme.Colors.surfaceRaised, in: Circle())
                    Text(agentLabel).font(Theme.Fonts.body)
                    Spacer()
                    Image(systemName: "ellipsis").foregroundStyle(Theme.Colors.textSecondary)
                }
                .padding(.horizontal, Theme.Space.lg)
                .padding(.vertical, Theme.Space.md)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .foregroundStyle(Theme.Colors.text)
        .background(Theme.Colors.bg.ignoresSafeArea())
        // Search the server a moment after typing stops; titles match instantly from what is on the phone.
        .task(id: query) {
            guard query.count >= 2 else { results = nil; return }
            try? await Task.sleep(for: .milliseconds(300))
            guard !Task.isCancelled else { return }
            let found = await searchServer(query)
            if !Task.isCancelled { results = found }
        }
    }
}

enum ChatFilter { case all, meetings, unread, drafts }

private struct FilterChip: View {
    let title: String
    let count: Int
    let on: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Text(title)
                if count > 0 { Text(count > 99 ? "99+" : String(count)).foregroundStyle(on ? Theme.Colors.text : Theme.Colors.textSecondary) }
            }
            .font(Theme.Fonts.caption.weight(.medium))
            .foregroundStyle(on ? Theme.Colors.text : Theme.Colors.textSecondary)
            .padding(.horizontal, Theme.Space.md)
            .padding(.vertical, 7)
            .background(on ? Theme.Colors.userBubble : Theme.Colors.surface, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}

/// Search results: chats whose title matches (known on the phone, shown at once), then messages found by the server.
private struct SearchResultsList: View {
    let titleMatches: [ChatSummary]
    let results: SearchResults?
    let query: String
    let openChat: (ChatSummary) -> Void
    let openHit: (String, String?, String) -> Void

    var body: some View {
        List {
            if !titleMatches.isEmpty {
                Section("Chats") {
                    ForEach(titleMatches) { chat in
                        Button { openChat(chat) } label: {
                            Text(chat.displayTitle).font(Theme.Fonts.body).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .listRowBackground(Theme.Colors.bg)
                    }
                }
            }
            if let results {
                if !results.messages.isEmpty {
                    Section("Messages") {
                        ForEach(results.messages) { hit in
                            Button { openHit(hit.chatID, hit.messageKey, hit.chatTitle) } label: {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack {
                                        Text(hit.chatTitle).font(Theme.Fonts.small.weight(.semibold)).lineLimit(1)
                                        Spacer()
                                        if let date = hit.date { Text(ChatSection.shortAge(date, now: Date())).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary) }
                                    }
                                    Text(hit.snippet).font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary).lineLimit(3)
                                }
                            }
                            .listRowBackground(Theme.Colors.bg)
                        }
                    }
                } else if titleMatches.isEmpty {
                    ContentUnavailableView.search(text: query).listRowBackground(Color.clear)
                }
            } else if query.count >= 2 {
                HStack { ProgressView(); Text("Searching messages…").foregroundStyle(Theme.Colors.textSecondary) }
                    .listRowBackground(Color.clear)
            }
        }
        .listStyle(.plain)
        .buttonStyle(.plain)
        .scrollContentBackground(.hidden)
        .background(Theme.Colors.bg)
        .scrollDismissesKeyboard(.immediately)
    }
}

/// One chat in the list: title, how stale and how big it is, and on the right a pin mark and the unread count.
private struct ChatRowLabel: View {
    let chat: ChatSummary
    let pinned: Bool
    let unread: Bool
    let unreadCount: Int
    /// The agent in this chat is waiting on an answer (an approval or a question).
    var waiting = false
    /// Unsent text in this chat's composer: shown in place of the meta line, as WhatsApp does.
    var draft: String? = nil

    private var meta: String {
        let age = chat.lastActive.map { ChatSection.shortAge($0, now: Date()) }
        return [age, ChatSection.workSummary(chat)].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
    }

    var body: some View {
        HStack(spacing: Theme.Space.sm) {
            VStack(alignment: .leading, spacing: 2) {
                Text(chat.displayTitle)
                    .font(unread ? Theme.Fonts.body.weight(.semibold) : Theme.Fonts.body)
                    .lineLimit(1)
                if let draft, !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    (Text("Draft: ").foregroundStyle(Theme.Colors.danger) + Text(draft.replacingOccurrences(of: "\n", with: " ")).foregroundStyle(Theme.Colors.textSecondary))
                        .font(Theme.Fonts.caption).lineLimit(1)
                } else {
                    Text(meta).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(1)
                }
            }
            Spacer(minLength: Theme.Space.sm)
            if waiting {
                Image(systemName: "exclamationmark.shield.fill").foregroundStyle(Color.orange)
                    .accessibilityLabel("Waiting for your answer")
            }
            if unread {
                Text(unreadCount > 0 ? String(unreadCount) : " ")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(Theme.Colors.onAccent)
                    .padding(.horizontal, 6)
                    .frame(minWidth: 20, minHeight: 20)
                    .background(Theme.Colors.accent, in: Capsule())
                    .accessibilityLabel(unreadCount > 0 ? "\(unreadCount) unread" : "Unread")
            }
        }
        .padding(.horizontal, Theme.Space.md)
        .padding(.vertical, 10)
        .contentShape(Rectangle())
    }
}

/// Every pinned message, on every device: this chat's first. A message opens in a reader that can sit over the
/// lower half of the screen while the chat above stays scrollable, the phone's version of reading side by side.
struct PinsSheet: View {
    let pins: [PinnedMessage]
    let currentChat: String?
    let title: (String) -> String
    let api: ParleyAPI
    let goTo: (PinnedMessage) -> Void
    let unpin: (PinnedMessage) -> Void
    @Environment(\.dismiss) private var dismiss

    private var groups: [(name: String, pins: [PinnedMessage])] {
        var out: [(String, [PinnedMessage])] = []
        let here = pins.filter { $0.chatID == currentChat }
        if !here.isEmpty { out.append(("This chat", here)) }
        var seen: [String] = []
        for pin in pins where pin.chatID != currentChat && !seen.contains(pin.chatID) { seen.append(pin.chatID) }
        for id in seen { out.append((title(id), pins.filter { $0.chatID == id })) }
        return out
    }

    var body: some View {
        NavigationStack {
            List {
                ForEach(groups, id: \.name) { group in
                    Section(group.name) {
                        ForEach(group.pins) { pin in
                            NavigationLink(value: pin) {
                                VStack(alignment: .leading, spacing: Theme.Space.xs) {
                                    HStack {
                                        Text(pin.role == "user" ? "You" : "Reply").font(Theme.Fonts.caption.weight(.semibold))
                                        if let date = pin.date { Text(messageTime(date)).font(Theme.Fonts.caption) }
                                    }
                                    .foregroundStyle(Theme.Colors.textSecondary)
                                    // A preview, so the markdown's marks (### , **, `) are dropped rather than shown raw.
                                    Text(pin.text.replacingOccurrences(of: #"(?m)^\s{0,3}#{1,6}\s+|\*\*|__|`"#, with: "", options: .regularExpression))
                                        .font(Theme.Fonts.small).foregroundStyle(Theme.Colors.text).lineLimit(4)
                                }
                            }
                            .swipeActions { Button("Remove", systemImage: "bookmark.slash") { unpin(pin) }.tint(.gray) }
                        }
                    }
                }
            }
            .overlay {
                if pins.isEmpty {
                    ContentUnavailableView("No saved messages", systemImage: "bookmark",
                                           description: Text("Save a message with the bookmark under it. Saved messages sync across devices."))
                }
            }
            .navigationTitle("Saved messages")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .navigationDestination(for: PinnedMessage.self) { pin in
                ScrollView {
                    Markdown(pin.text).markdownTheme(.parley).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(Theme.Space.lg)
                }
                .navigationTitle(title(pin.chatID))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu {
                            Button("Go to message", systemImage: "arrow.up.right") { goTo(pin) }
                            Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = pin.text }
                            Button("Remove from saved", systemImage: "bookmark.slash", role: .destructive) { unpin(pin); dismiss() }
                        } label: { Image(systemName: "ellipsis.circle") }
                    }
                }
            }
        }
        .tint(Theme.Colors.accent)
        .presentationDetents([.medium, .large])
        .presentationBackgroundInteraction(.enabled(upThrough: .medium))
    }
}

func deleteChatMessage(meetingCount: Int) -> String {
    let base = "The chat and its history are removed from the server. This can't be undone."
    guard meetingCount > 0 else { return base }
    let recordings = meetingCount == 1 ? "1 recording. It" : "\(meetingCount) recordings. They"
    return base + "\n\nThis chat contains \(recordings) will be deleted too."
}

/// One chat's details, with the two things worth doing to a chat: rename it and delete it.
private struct ChatInfoSheet: View {
    let api: ParleyAPI
    @State private var meetingCount = 0
    let chat: ChatSummary
    let pinned: Bool
    let rename: (String) async -> Bool
    let delete: () async throws -> Void
    @State private var title: String
    @State private var confirmDelete = false
    @State private var failed: String?
    @State private var busy = false
    @Environment(\.dismiss) private var dismiss

    init(chat: ChatSummary, api: ParleyAPI, pinned: Bool, rename: @escaping (String) async -> Bool, delete: @escaping () async throws -> Void) {
        self.api = api
        self.chat = chat
        self.pinned = pinned
        self.rename = rename
        self.delete = delete
        _title = State(initialValue: chat.displayTitle)
    }

    private var trimmed: String { title.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Section("Name") {
                    TextField("Chat name", text: $title)
                }
                Section("About") {
                    if let date = chat.lastActive { LabeledContent("Last active", value: date.formatted(date: .abbreviated, time: .shortened)) }
                    if let turns = chat.turnCount { LabeledContent("Turns", value: String(turns)) }
                    if let tools = chat.toolCount { LabeledContent("Tool calls", value: String(tools)) }
                    if let messages = chat.messageCount { LabeledContent("Messages", value: String(messages)) }
                    LabeledContent("Pinned", value: pinned ? "Yes" : "No")
                }
                if let failed { Section { Text(failed).foregroundStyle(Theme.Colors.danger) } }
                Section {
                    Button("Delete chat", systemImage: "trash", role: .destructive) {
                        busy = true
                        Task {
                            defer { busy = false }
                            do {
                                meetingCount = try await api.meetingCount(chat.chatID)
                                confirmDelete = true
                            } catch { failed = "Couldn’t check for meetings. Try again." }
                        }
                    }
                }
            }
            .disabled(busy)
            .navigationTitle("Chat info")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        busy = true
                        Task {
                            if await rename(trimmed) { dismiss() } else { failed = "Couldn't rename the chat."; busy = false }
                        }
                    }
                    .disabled(trimmed.isEmpty || trimmed == chat.displayTitle)
                }
            }
            .confirmationDialog("Delete “\(chat.displayTitle)”?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete for all devices", role: .destructive) {
                    busy = true
                    Task {
                        defer { busy = false }
                        do { try await delete(); dismiss() }
                        catch ParleyAPI.APIError.badStatus(409) { failed = "Stop the recording first." }
                        catch { failed = "Couldn't delete the chat." }
                    }
                }
            } message: {
                Text(deleteChatMessage(meetingCount: meetingCount))
            }
        }
        .tint(Theme.Colors.accent)
        .presentationDetents([.medium, .large])
    }
}

/// Everything that is not chat. Each row is one optional feature; a feature the server does not offer is simply
/// not listed (the server says which it has).
struct MoreSheet: View {
    enum Screen: String, Hashable { case meetings, documents, activity, tasks, usage, skills, settings }

    let api: ParleyAPI
    let docs: DocShelfStore
    let chatTitle: (String) -> String
    var attention: AttentionCenter? = nil
    var startAt: Screen?
    let openChat: (String, String) -> Void
    @State private var path: [Screen] = []
    @Environment(CallSession.self) private var call
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    NavigationLink(value: Screen.documents) {
                        HStack {
                            Label("Documents", systemImage: "doc.text")
                            Spacer()
                            if !docs.shelf.docs.isEmpty { Text("\(docs.shelf.docs.count)").foregroundStyle(Theme.Colors.textSecondary) }
                        }
                    }
                    NavigationLink(value: Screen.activity) { Label("Activity", systemImage: "bell") }
                }
                // Tasks, Usage and Skills live in Settings behind Advanced settings, as on the web
                // (the `-moreScreen tasks|usage|skills` hooks still open them directly).
                Section {
                    NavigationLink(value: Screen.settings) { Label("Settings", systemImage: "gearshape") }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.Colors.bg)
            .navigationTitle("More")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .navigationDestination(for: Screen.self) { screen in
                switch screen {
                case .meetings: MeetingsScreen(api: api, openChat: openChat)
                case .documents: DocumentsScreen(store: docs, api: api, openChat: openChat)
                case .activity: ActivityScreen(api: api, chatTitle: chatTitle, attention: attention, openChat: openChat)
                case .tasks: TasksScreen(api: api)
                case .usage: UsageScreen(api: api)
                case .skills: SkillsScreen(api: api)
                case .settings: SettingsScreen(api: api)
                }
            }
        }
        .tint(Theme.Colors.accent)
        .overlay { PresenceOverlay(call: call).padding(.top, 44) }
        .modifier(PocketLockCover())
        .presentationDetents([.large])
        .onAppear { if let startAt { path = [startAt] } }
        .onChange(of: path) { old, new in
            if old.contains(.settings) && !new.contains(.settings) {
                Task { await MeetingRecorder.shared.agent.loadSpeakMode(api: api) }
            }
        }
    }

}

private struct PocketLockCover: ViewModifier {
    var enabled = true

    func body(content: Content) -> some View {
        let recorder = MeetingRecorder.shared
        // Read observable state during body evaluation so stopping a meeting dismisses the cover too.
        let presented = enabled && MeetingPocketLock.isPresented(
            requested: recorder.locked, isRecording: recorder.isRecording, captureID: recorder.captureID
        )
        return content.fullScreenCover(isPresented: Binding(get: { presented }, set: {
            if !$0 { recorder.locked = false }
        })) {
            PocketLock()
        }
    }
}

/// The shelf: what sits beside the chats rather than in them. Documents the agent has shown (the same list as the
/// desktop's side panel), pinned messages, and recent activity, one tap from any screen.
enum ShelfTab: String, CaseIterable { case documents, pins, activity }

struct ShelfSheet<Documents: View, Pins: View, Activity: View>: View {
    @Binding var tab: ShelfTab
    let docCount: Int
    let pinCount: Int
    @ViewBuilder let documents: () -> Documents
    @ViewBuilder let pins: () -> Pins
    @ViewBuilder let activity: () -> Activity

    var body: some View {
        VStack(spacing: 0) {
            Picker("Shelf", selection: $tab) {
                Text(docCount > 0 ? "Documents \(docCount)" : "Documents").tag(ShelfTab.documents)
                Text(pinCount > 0 ? "Saved \(pinCount)" : "Saved").tag(ShelfTab.pins)
                Text("Activity").tag(ShelfTab.activity)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, Theme.Space.lg).padding(.top, Theme.Space.lg).padding(.bottom, Theme.Space.sm)
            switch tab {
            case .documents: documents()
            case .pins: pins()
            case .activity: activity()
            }
        }
        .background(Theme.Colors.bg)
        .presentationDetents([.large])
    }
}
