import SwiftUI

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
    @State private var path: [ChatRoute] = UserDefaults.standard.bool(forKey: "drawer") ? [] : [.fresh(AppShell.mintChatID())]
    @State private var showMore = UserDefaults.standard.bool(forKey: "more")
    @AppStorage("agentLabel") private var agentLabel = "Parley"

    var body: some View {
        NavigationStack(path: $path) {
            ChatListPage(chats: chats.chats, pinned: chats.pinned, unread: chats.unread, unreadCounts: chats.unreadCounts, agentLabel: agentLabel,
                         onTogglePin: { chat in Task { await chats.togglePin(chat.chatID, api: api) } },
                         onMarkUnread: { chat in Task { await chats.markUnread(chat.chatID, api: api) } },
                         onSelect: { chat in open(.saved(chat)) },
                         onNew: { open(.fresh(AppShell.mintChatID())) },
                         onMore: { showMore = true },
                         onRefresh: { await chats.refresh(api: api) })
                .toolbar(.hidden, for: .navigationBar)
                .navigationDestination(for: ChatRoute.self) { route in
                    ChatScreen(api: api, hub: hub, route: route, agentLabel: agentLabel, chats: chats) {
                        // "New chat" from inside a chat replaces it, so back still lands on the list.
                        path = [.fresh(AppShell.mintChatID())]
                    }
                    .id(route.chatID)
                }
        }
        .tint(Theme.Colors.text)   // bar icons are neutral; green is kept for send, links and selection
        .background(Theme.Colors.bg)
        .sheet(isPresented: $showMore) { MoreSheet() }
        .task {
            hub.start(api: api) { [chats, api] in Task { await chats.refresh(api: api) } }
            if let label = await api.agentLabel() { agentLabel = label }
            await chats.refresh(api: api)
            // Test hook: `-openChat <n>` on launch opens the n-th chat, so a build can be checked without taps.
            if let n = Int(UserDefaults.standard.string(forKey: "openChat") ?? ""), chats.chats.indices.contains(n),
               !UserDefaults.standard.bool(forKey: "drawer") {
                path = [.saved(chats.chats[n])]
            }
        }
    }

    private func open(_ route: ChatRoute) {
        UIImpactFeedbackGenerator(style: .soft).impactOccurred()
        path = [route]
    }

    /// Chat ids are minted by the client, in the same form the web app uses.
    static func mintChatID() -> String { "parley:" + UUID().uuidString.lowercased() }
}

/// The chat list, newest activity first.
struct ChatListPage: View {
    let chats: [ChatSummary]
    var pinned: [String] = []
    var unread: Set<String> = []
    var unreadCounts: [String: Int] = [:]
    let agentLabel: String
    var onTogglePin: (ChatSummary) -> Void = { _ in }
    var onMarkUnread: (ChatSummary) -> Void = { _ in }
    let onSelect: (ChatSummary) -> Void
    let onNew: () -> Void
    let onMore: () -> Void
    let onRefresh: () async -> Void
    @State private var search = ""

    private var visible: [ChatSummary] {
        let q = search.trimmingCharacters(in: .whitespaces)
        return q.isEmpty ? chats : chats.filter { $0.displayTitle.localizedCaseInsensitiveContains(q) }
    }

    private var sections: [ChatSection] { ChatSection.group(visible, pinned: pinned, now: Date()) }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Image("ParleyMark").resizable().scaledToFit().frame(width: 26, height: 26).foregroundStyle(Theme.Colors.accent)
                Text("Parley").font(.system(.title2, design: .serif).weight(.semibold))
                Spacer()
                Button("New chat", systemImage: "square.and.pencil", action: onNew)
                    .labelStyle(.iconOnly).font(.title3).tint(Theme.Colors.text)
            }
            .padding(.horizontal, Theme.Space.lg)
            .padding(.top, Theme.Space.sm)

            HStack(spacing: Theme.Space.sm) {
                Image(systemName: "magnifyingglass").foregroundStyle(Theme.Colors.textSecondary)
                TextField("Search chats", text: $search).autocorrectionDisabled()
                if !search.isEmpty {
                    Button { search = "" } label: {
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

            List {
                ForEach(sections) { section in
                    Section {
                        ForEach(section.chats) { chat in
                            let isPinned = pinned.contains(chat.chatID)
                            let isUnread = unread.contains(chat.chatID)
                            Button { onSelect(chat) } label: {
                                ChatRowLabel(chat: chat, pinned: isPinned, unread: isUnread, unreadCount: unreadCounts[chat.chatID] ?? 0)
                            }
                            .buttonStyle(.plain)
                            .listRowInsets(EdgeInsets(top: 2, leading: Theme.Space.sm, bottom: 2, trailing: Theme.Space.sm))
                            .listRowSeparator(.hidden)
                            .listRowBackground(Color.clear)
                            // Swipe right to pin, left to mark unread; long-press offers the same.
                            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                                Button(isPinned ? "Unpin" : "Pin", systemImage: isPinned ? "pin.slash" : "pin") { onTogglePin(chat) }
                                    .tint(Theme.Colors.accent)
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                Button("Unread", systemImage: "envelope.badge") { onMarkUnread(chat) }.tint(.gray)
                            }
                            .contextMenu {
                                Button(isPinned ? "Unpin" : "Pin", systemImage: isPinned ? "pin.slash" : "pin") { onTogglePin(chat) }
                                Button("Mark unread", systemImage: "envelope.badge") { onMarkUnread(chat) }
                            }
                        }
                    } header: {
                        Text(section.title)
                            .font(Theme.Fonts.caption.weight(.semibold))
                            .foregroundStyle(Theme.Colors.textSecondary)
                            .textCase(nil)
                    }
                    .listSectionSeparator(.hidden)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .refreshable { await onRefresh() }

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
    }
}

/// One chat in the list: title, how stale and how big it is, and on the right a pin mark and the unread count.
private struct ChatRowLabel: View {
    let chat: ChatSummary
    let pinned: Bool
    let unread: Bool
    let unreadCount: Int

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
                Text(meta).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(1)
            }
            Spacer(minLength: Theme.Space.sm)
            if unread {
                Text(unreadCount > 0 ? String(unreadCount) : " ")
                    .font(.caption2.weight(.bold))
                    .foregroundStyle(Theme.Colors.onAccent)
                    .padding(.horizontal, 6)
                    .frame(minWidth: 20, minHeight: 20)
                    .background(Theme.Colors.accent, in: Capsule())
                    .accessibilityLabel(unreadCount > 0 ? "\(unreadCount) unread" : "Unread")
            }
            if pinned {
                Image(systemName: "pin.fill").font(.system(size: 12)).foregroundStyle(Theme.Colors.textSecondary)
                    .accessibilityLabel("Pinned")
            }
        }
        .padding(.horizontal, Theme.Space.md)
        .padding(.vertical, 8)
        .contentShape(Rectangle())
    }
}

/// Everything that is not chat. Each row is one optional feature; the ones not built yet say so.
struct MoreSheet: View {
    @AppStorage("serverURL") private var serverURL = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach([("Tasks", "clock.arrow.2.circlepath"), ("Usage", "chart.bar"), ("Skills", "square.stack.3d.up"), ("Meetings", "waveform")], id: \.0) { row in
                        HStack {
                            Label(row.0, systemImage: row.1)
                            Spacer()
                            Text("Soon").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                        }
                        .foregroundStyle(Theme.Colors.textSecondary)
                    }
                }
                Section("Server") {
                    Text(URL(string: serverURL)?.host ?? serverURL).foregroundStyle(Theme.Colors.textSecondary)
                    Button("Change server") { serverURL = ""; dismiss() }
                }
            }
            .navigationTitle("More")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}
