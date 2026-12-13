import SwiftUI

/// The app's frame: one chat on screen (a new one by default), the chat list in a drawer that slides in from the
/// left, and everything that is not chat behind "More".
struct AppShell: View {
    let api: ParleyAPI
    @State private var chats = ChatListStore()
    @State private var hub = LiveHub()
    /// The saved chat on screen; nil while the screen shows a chat that has not been sent to yet.
    @State private var current: ChatSummary?
    @State private var freshChatID = AppShell.mintChatID()
    @State private var drawerOpen = UserDefaults.standard.bool(forKey: "drawer")
    @State private var drag: CGFloat = 0
    @State private var showMore = UserDefaults.standard.bool(forKey: "more")
    @AppStorage("agentLabel") private var agentLabel = "Parley"

    private var activeChatID: String { current?.chatID ?? freshChatID }

    var body: some View {
        GeometryReader { geo in
            let width = min(geo.size.width * 0.86, 360)
            let progress = max(0, min(1, ((drawerOpen ? width : 0) + drag) / width))
            ZStack(alignment: .leading) {
                NavigationStack {
                    ChatScreen(api: api, hub: hub, chatID: activeChatID, isNew: current == nil, agentLabel: agentLabel, chats: chats) { firstText in
                        // The first message turns the blank screen into a real chat.
                        current = ChatSummary(chatID: freshChatID, source: "parley", title: nil, messageCount: 1,
                                              lastActiveAt: nil, firstUserMessage: firstText)
                    }
                    .id(activeChatID)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarLeading) {
                            Button("Chats", systemImage: "line.3.horizontal") { setDrawer(true) }
                        }
                        ToolbarItem(placement: .principal) {
                            Text(current?.displayTitle ?? "").font(Theme.Fonts.small.weight(.semibold)).lineLimit(1)
                        }
                        ToolbarItem(placement: .topBarTrailing) {
                            Button("New chat", systemImage: "square.and.pencil") { startNewChat() }
                                .disabled(current == nil)
                        }
                    }
                }
                .tint(Theme.Colors.text)   // bar icons are neutral; green is kept for send, links and selection

                Color.black.opacity(0.45 * progress)
                    .ignoresSafeArea()
                    .allowsHitTesting(progress > 0.01)
                    .onTapGesture { setDrawer(false) }

                DrawerView(chats: chats.chats, pinned: chats.pinned, unread: chats.unread, selected: current?.chatID, agentLabel: agentLabel,
                           onTogglePin: { chat in Task { await chats.togglePin(chat.chatID, api: api) } },
                           onMarkUnread: { chat in Task { await chats.markUnread(chat.chatID, api: api) } },
                           onSelect: { chat in current = chat; setDrawer(false) },
                           onNew: { startNewChat(); setDrawer(false) },
                           onMore: { showMore = true },
                           onRefresh: { await chats.refresh(api: api) })
                    .frame(width: width)
                    .offset(x: (progress - 1) * width)
            }
            // Swipe right anywhere to open the chat list, left to close it. Mostly-vertical drags are left to scrolling.
            .simultaneousGesture(
                DragGesture(minimumDistance: 20)
                    .onChanged { value in
                        guard abs(value.translation.width) > abs(value.translation.height) * 1.5 else { return }
                        drag = drawerOpen ? min(0, value.translation.width) : max(0, value.translation.width)
                    }
                    .onEnded { value in
                        let moved = drag
                        let fling = value.predictedEndTranslation.width
                        withAnimation(.snappy(duration: 0.25)) {
                            if drawerOpen { if moved < -60 || fling < -200 { drawerOpen = false } }
                            else if moved > 60 || (moved > 0 && fling > 200) { drawerOpen = true }
                            drag = 0
                        }
                    }
            )
        }
        .background(Theme.Colors.bg)
        .sheet(isPresented: $showMore) { MoreSheet() }
        .task {
            hub.start(api: api) { [chats, api] in Task { await chats.refresh(api: api) } }
            if let label = await api.agentLabel() { agentLabel = label }
            await chats.refresh(api: api)
            // Test hook: `-openChat <n>` on launch opens the n-th chat, so a build can be checked without taps.
            if let n = Int(UserDefaults.standard.string(forKey: "openChat") ?? ""), current == nil, chats.chats.indices.contains(n) {
                current = chats.chats[n]
            }
        }
    }

    private func setDrawer(_ open: Bool) {
        UIImpactFeedbackGenerator(style: .soft).impactOccurred()
        withAnimation(.snappy(duration: 0.25)) { drawerOpen = open }
    }

    private func startNewChat() {
        current = nil
        freshChatID = AppShell.mintChatID()
    }

    /// Chat ids are minted by the client, in the same form the web app uses.
    static func mintChatID() -> String { "parley:" + UUID().uuidString.lowercased() }
}

/// The chat list, newest activity first.
struct DrawerView: View {
    let chats: [ChatSummary]
    var pinned: [String] = []
    var unread: Set<String> = []
    let selected: String?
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
            }
            .font(Theme.Fonts.small)
            .padding(.horizontal, Theme.Space.md)
            .padding(.vertical, 9)
            .background(Theme.Colors.surfaceRaised, in: Capsule())
            .padding(.horizontal, Theme.Space.lg)
            .padding(.vertical, Theme.Space.md)

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(sections) { section in
                      Text(section.title)
                        .font(Theme.Fonts.caption.weight(.semibold))
                        .foregroundStyle(Theme.Colors.textSecondary)
                        .padding(.horizontal, Theme.Space.md)
                        .padding(.top, Theme.Space.lg)
                        .padding(.bottom, Theme.Space.xs)
                      ForEach(section.chats) { chat in
                        Button { onSelect(chat) } label: {
                            HStack(alignment: .firstTextBaseline) {
                                if unread.contains(chat.chatID) {
                                    Circle().fill(Theme.Colors.accent).frame(width: 8, height: 8).accessibilityLabel("Unread")
                                }
                                Text(chat.displayTitle).font(unread.contains(chat.chatID) ? Theme.Fonts.body.weight(.semibold) : Theme.Fonts.body).lineLimit(1)
                                Spacer(minLength: Theme.Space.sm)
                                if let date = chat.lastActive {
                                    Text(ChatSection.shortAge(date, now: Date()))
                                        .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                                }
                            }
                            .padding(.horizontal, Theme.Space.md)
                            .padding(.vertical, 11)
                            .background(chat.chatID == selected ? Theme.Colors.surfaceRaised : .clear,
                                        in: RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .contextMenu {
                            Button(pinned.contains(chat.chatID) ? "Unpin" : "Pin", systemImage: pinned.contains(chat.chatID) ? "pin.slash" : "pin") { onTogglePin(chat) }
                            Button("Mark unread", systemImage: "envelope.badge") { onMarkUnread(chat) }
                        }
                      }
                    }
                }
                .padding(.horizontal, Theme.Space.sm)
            }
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
        .background(Theme.Colors.surface.ignoresSafeArea())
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
