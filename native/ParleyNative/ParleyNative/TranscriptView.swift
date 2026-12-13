import MarkdownUI
import PhotosUI
import SwiftUI

/// One chat: transcript above, composer below. A chat that has never been sent to shows a greeting instead.
struct ChatScreen: View {
    let api: ParleyAPI
    let hub: LiveHub
    let chatID: String
    let isNew: Bool
    let agentLabel: String
    let chats: ChatListStore
    let onNewChat: () -> Void
    @State private var store: TranscriptStore
    @State private var actions: TranscriptActions
    @State private var composerHeight: CGFloat = 64
    @State private var showPins = false
    @State private var jumpTo: Int?
    /// The bar's title: the chat's saved title, or for a new chat its first message once sent.
    @State private var title: String
    @Environment(\.scenePhase) private var scenePhase

    init(api: ParleyAPI, hub: LiveHub, route: ChatRoute, agentLabel: String, chats: ChatListStore, onNewChat: @escaping () -> Void) {
        let chatID = route.chatID
        self.api = api
        self.hub = hub
        self.chatID = chatID
        self.agentLabel = agentLabel
        self.chats = chats
        self.onNewChat = onNewChat
        if case .saved(let chat) = route {
            isNew = false
            _title = State(initialValue: chat.displayTitle)
        } else {
            isNew = true
            _title = State(initialValue: "")
        }
        let store = TranscriptStore(chatID: chatID)
        _store = State(initialValue: store)
        _actions = State(initialValue: TranscriptActions(api: api, store: store) { [chats] date in
            Task { await chats.markUnread(chatID, from: date, api: api) }
        })
    }

    var body: some View {
        ZStack(alignment: .bottom) {
            Theme.Colors.bg.ignoresSafeArea()
            if store.items.isEmpty {
                Group {
                    if isNew {
                        Greeting()
                    } else if let error = store.error {
                        ContentUnavailableView("Couldn't load this chat", systemImage: "exclamationmark.triangle", description: Text(error))
                    } else if !store.loadedOnce {
                        ProgressView()
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                // The list runs under the navigation bar and under the floating composer; the keyboard still
                // shrinks it, and the composer's height is handed over as a bottom inset.
                TranscriptList(items: store.items, hasMore: store.hasMore, bottomInset: composerHeight, actions: actions, jumpTo: $jumpTo) {
                    Task { await store.loadOlder(api: api) }
                }
                .ignoresSafeArea(.container, edges: [.top, .bottom])
            }
            ComposerBar(chatID: chatID, placeholder: "Message \(agentLabel)", error: store.sendError) { text, files in
                if title.isEmpty { title = text.isEmpty ? "Attachment" : text }
                return await store.send(text, attachments: files, api: api)
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerHeight = $0 }
        }
        .tint(Theme.Colors.accent)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text(title).font(Theme.Fonts.small.weight(.semibold)).lineLimit(1)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button("New chat", systemImage: "square.and.pencil", action: onNewChat)
                    .tint(Theme.Colors.text)
                    .disabled(isNew && store.items.isEmpty)
            }
            if !store.pins.isEmpty {
                ToolbarItem(placement: .topBarTrailing) {
                    Button { showPins = true } label: {
                        Label("\(store.pins.count)", systemImage: "pin").labelStyle(.titleAndIcon).font(Theme.Fonts.small)
                    }
                    .tint(Theme.Colors.text)
                    .accessibilityLabel("\(store.pins.count) pinned messages")
                }
            }
        }
        .sheet(isPresented: $showPins) {
            PinsSheet(pins: store.pins, isLoaded: { store.itemID(forKey: $0) != nil }) { pin in
                showPins = false
                if let id = store.itemID(forKey: pin.key) { jumpTo = id }
            } unpin: { pin in
                Task { await store.togglePin(Message(id: 0, key: pin.key, text: pin.text, date: pin.date), role: pin.role, api: api) }
            }
        }
        .task {
            hub.listen(chat: chatID) { [store, api] event in store.receive(event, api: api) }
            guard !isNew else { return }
            await store.refresh(api: api)
            await store.loadPins(api: api)
        }
        // While this chat is on screen: keep its read pointer current and tell the server it is being watched, so
        // the phone does not also get a push for it. The server forgets after 10 s, hence the repeat.
        .task(id: scenePhase) {
            guard scenePhase == .active else {
                await api.reportVisibility(visible: false, chat: nil)
                return
            }
            if !store.items.isEmpty { await store.refresh(api: api) }
            while !Task.isCancelled {
                if !store.items.isEmpty {
                    await api.reportVisibility(visible: true, chat: chatID)
                    await chats.markSeen(chatID, api: api)
                }
                try? await Task.sleep(for: .seconds(8))
            }
        }
        .onDisappear {
            hub.stopListening(chat: chatID)
            Task { await api.reportVisibility(visible: false, chat: nil) }
        }
    }
}

private struct Greeting: View {
    var body: some View {
        VStack(spacing: Theme.Space.lg) {
            Image("ParleyMark").resizable().scaledToFit().frame(width: 44, height: 44).foregroundStyle(Theme.Colors.accent)
            Text("What's on your mind?")
                .font(.system(.title, design: .serif))
                .foregroundStyle(Theme.Colors.text)
        }
        .padding(.bottom, 80)
    }
}

/// The Parley mark, breathing, while the agent works.
private struct WorkingMark: View {
    @State private var on = false

    var body: some View {
        Image("ParleyMark").resizable().scaledToFit()
            .frame(width: 20, height: 20)
            .foregroundStyle(Theme.Colors.accent)
            .opacity(on ? 1 : 0.35)
            .scaleEffect(on ? 1 : 0.86)
            .animation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true), value: on)
            .onAppear { on = true }
            .accessibilityLabel("Working")
    }
}

/// "18:11" today, "12 Dec, 18:11" otherwise.
func messageTime(_ date: Date) -> String {
    Calendar.current.isDateInToday(date)
        ? date.formatted(date: .omitted, time: .shortened)
        : date.formatted(.dateTime.day().month(.abbreviated).hour().minute())
}

struct TranscriptItemView: View {
    let item: TranscriptItem
    @Environment(TranscriptActions.self) private var actions

    var body: some View {
        switch item {
        case .user(let message):
            VStack(alignment: .trailing, spacing: Theme.Space.xs) {
                if !message.attachments.isEmpty { AttachmentGrid(files: message.attachments, api: actions.api) }
                if !message.text.isEmpty {
                    Text(message.text)
                        .font(Theme.Fonts.body)
                        .foregroundStyle(Theme.Colors.text)
                        .textSelection(.enabled)
                        .padding(.horizontal, Theme.Space.lg)
                        .padding(.vertical, 10)
                        .background(Theme.Colors.userBubble, in: RoundedRectangle(cornerRadius: Theme.Radius.bubble, style: .continuous))
                }
                MessageActions(message: message, role: "user")
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, 56)
        case .assistant(let message):
            if let job = message.cronJob {
                // A scheduled job's output: a card with an accent edge, so it reads as a report, not a reply.
                VStack(alignment: .leading, spacing: Theme.Space.sm) {
                    Label("Scheduled", systemImage: "clock").font(.caption2.weight(.semibold)).foregroundStyle(Theme.Colors.accent)
                        .textCase(.uppercase)
                    Text(job).font(Theme.Fonts.small.weight(.semibold)).foregroundStyle(Theme.Colors.text)
                    Markdown(message.text)
                        .markdownTheme(.parley)
                        .textSelection(.enabled)
                    MessageActions(message: message, role: "assistant")
                }
                .padding(Theme.Space.md)
                .padding(.leading, Theme.Space.xs)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.Colors.surface)
                .overlay(alignment: .leading) { Theme.Colors.accent.frame(width: 3) }
                .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
            } else {
                VStack(alignment: .leading, spacing: Theme.Space.sm) {
                    Markdown(message.text)
                        .markdownTheme(.parley)
                        .textSelection(.enabled)
                    if !message.pending { MessageActions(message: message, role: "assistant") }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        case .tools(_, let names):
            ToolRunView(names: names)
        case .working:
            WorkingMark().frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, Theme.Space.xs)
        }
    }
}

/// Photos and files sent with a message.
private struct AttachmentGrid: View {
    let files: [RowAttachment]
    let api: ParleyAPI

    var body: some View {
        VStack(alignment: .trailing, spacing: Theme.Space.xs) {
            ForEach(Array(files.enumerated()), id: \.offset) { _, file in
                if file.isImage, file.purged != true, let path = file.thumbUrl ?? file.url, let url = api.absolute(path) {
                    AsyncImage(url: url) { phase in
                        if let image = phase.image {
                            image.resizable().scaledToFill()
                        } else {
                            Theme.Colors.surfaceRaised.overlay { if phase.error == nil { ProgressView() } else { Image(systemName: "photo") } }
                        }
                    }
                    .frame(width: 200, height: 200)
                    .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.bubble, style: .continuous))
                } else {
                    Label(file.fileName ?? "File", systemImage: file.purged == true ? "doc.badge.clock" : "doc")
                        .font(Theme.Fonts.small)
                        .lineLimit(1)
                        .padding(.horizontal, Theme.Space.md)
                        .padding(.vertical, Theme.Space.sm)
                        .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
                }
            }
        }
    }
}

/// The small row under a message: copy, pin, the time, and (for replies) "mark unread from here".
private struct MessageActions: View {
    let message: Message
    let role: String
    @Environment(TranscriptActions.self) private var actions
    @State private var copied = false
    @State private var markedUnread = false

    var body: some View {
        HStack(spacing: Theme.Space.lg) {
            if message.pending {
                Text("Sending…").font(.caption2)
            } else {
                Button {
                    UIPasteboard.general.string = message.text
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                }
                .accessibilityLabel("Copy")
                if message.key != nil {
                    let pinned = actions.isPinned(message)
                    Button { actions.togglePin(message, role: role) } label: {
                        Image(systemName: pinned ? "pin.fill" : "pin").foregroundStyle(pinned ? Theme.Colors.accent : Theme.Colors.textSecondary)
                    }
                    .accessibilityLabel(pinned ? "Unpin" : "Pin")
                }
                if role == "assistant", message.date != nil {
                    Button {
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        actions.markUnreadFrom(message.date)
                        markedUnread = true
                        Task { try? await Task.sleep(for: .seconds(1.5)); markedUnread = false }
                    } label: {
                        Image(systemName: markedUnread ? "checkmark" : "envelope.badge")
                    }
                    .accessibilityLabel("Mark unread from here")
                }
                if let date = message.date {
                    Text(messageTime(date)).font(.caption2)
                }
            }
        }
        .font(.system(size: 14))
        .foregroundStyle(Theme.Colors.textSecondary)
        .buttonStyle(.plain)
        .padding(.horizontal, role == "user" ? Theme.Space.xs : 0)
    }
}

private struct ToolRunView: View {
    let names: [String]

    private var summary: String {
        var seen: [String] = []
        for n in names where !seen.contains(n) { seen.append(n) }
        let shown = seen.prefix(3).joined(separator: ", ")
        let more = seen.count > 3 ? " +\(seen.count - 3)" : ""
        return names.count == 1 ? shown : "\(names.count) steps · \(shown)\(more)"
    }

    var body: some View {
        Label(summary, systemImage: "wrench.and.screwdriver")
            .font(Theme.Fonts.caption)
            .foregroundStyle(Theme.Colors.textSecondary)
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension MarkdownUI.Theme {
    /// Body text in the system font at the reader's text size; monospace only for code.
    static let parley = MarkdownUI.Theme()
        .text {
            ForegroundColor(Theme.Colors.text)
            FontSize(17)
        }
        .link { ForegroundColor(Theme.Colors.accent) }
        .strong { FontWeight(.semibold) }
        .paragraph { configuration in
            configuration.label.relativeLineSpacing(.em(0.22)).markdownMargin(top: 0, bottom: 14)
        }
        .heading1 { configuration in
            configuration.label.markdownTextStyle { FontWeight(.semibold); FontSize(.em(1.4)) }.markdownMargin(top: 20, bottom: 10)
        }
        .heading2 { configuration in
            configuration.label.markdownTextStyle { FontWeight(.semibold); FontSize(.em(1.2)) }.markdownMargin(top: 18, bottom: 8)
        }
        .heading3 { configuration in
            configuration.label.markdownTextStyle { FontWeight(.semibold); FontSize(.em(1.05)) }.markdownMargin(top: 16, bottom: 6)
        }
        .listItem { configuration in
            configuration.label.markdownMargin(top: .em(0.3))
        }
        .code {
            FontFamilyVariant(.monospaced)
            FontSize(.em(0.88))
            BackgroundColor(Theme.Colors.surfaceRaised)
        }
        .codeBlock { configuration in
            ScrollView(.horizontal, showsIndicators: false) {
                configuration.label
                    .markdownTextStyle {
                        FontFamilyVariant(.monospaced)
                        FontSize(.em(0.85))
                    }
                    .padding(Theme.Space.md)
            }
            .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
            .markdownMargin(top: 8, bottom: 14)
        }
        .table { configuration in
            // Wide tables scroll sideways instead of squeezing their columns.
            ScrollView(.horizontal, showsIndicators: false) {
                configuration.label
                    .fixedSize(horizontal: false, vertical: true)
                    .markdownTableBorderStyle(.init(color: Theme.Colors.separator))
                    .markdownTableBackgroundStyle(.alternatingRows(Color.clear, Theme.Colors.surface))
            }
            .markdownMargin(top: 8, bottom: 14)
        }
        .tableCell { configuration in
            configuration.label
                .markdownTextStyle { if configuration.row == 0 { FontWeight(.semibold) } }
                .fixedSize(horizontal: false, vertical: true)
                .frame(minWidth: 90, maxWidth: 240, alignment: .leading)
                .padding(.vertical, 7)
                .padding(.horizontal, 11)
        }
}

/// A floating pill that grows with the text: attach on the left, camera and send on the right. Send is always
/// there, grey until there is something to send.
private struct ComposerBar: View {
    let chatID: String
    let placeholder: String
    let error: String?
    let send: (String, [OutgoingAttachment]) async -> Bool
    /// The text and its undo buffer, kept per chat across launches.
    @State private var draft = ComposerDraft()
    private var text: String { draft.text }
    @State private var files: [OutgoingAttachment] = []
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var showCamera = false
    @FocusState private var focused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canSend: Bool { !trimmed.isEmpty || !files.isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xs) {
            if let error {
                Text("Not sent: \(error)").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger).padding(.horizontal, Theme.Space.md)
            }
            VStack(alignment: .leading, spacing: 0) {
                if !files.isEmpty {
                    AttachmentChips(files: files) { file in files.removeAll { $0.id == file.id } }
                }
                HStack(alignment: .bottom, spacing: 2) {
                    Menu {
                        Button("Photo library", systemImage: "photo.on.rectangle") { showPhotos = true }
                        Button("Files", systemImage: "folder") { showFiles = true }
                    } label: {
                        CircleIcon(symbol: "plus")
                    }
                    .accessibilityLabel("Attach")
                    .padding(.bottom, 5)
                    TextField(placeholder, text: $draft.text, axis: .vertical)
                        .font(Theme.Fonts.body)
                        .lineLimit(1...8)
                        .focused($focused)
                        .padding(.leading, Theme.Space.xs)
                        .padding(.vertical, 11)
                        .onChange(of: focused) { _, isFocused in
                            if isFocused { StallWatch.shared.mark("composer focused, keyboard coming up") }
                        }
                    if trimmed.isEmpty {
                        if draft.canRestore {
                            // Undo for the clear button: brings the cleared text back, however long ago.
                            Button {
                                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                                _ = draft.restore()
                            } label: { CircleIcon(symbol: "arrow.uturn.backward") }
                                .accessibilityLabel("Restore cleared text")
                                .padding(.bottom, 5)
                        }
                        Button { showCamera = true } label: { CircleIcon(symbol: "camera") }
                            .accessibilityLabel("Camera")
                            .padding(.bottom, 5)
                    } else {
                        Button {
                            UIImpactFeedbackGenerator(style: .light).impactOccurred()
                            _ = draft.clear()
                        } label: { CircleIcon(symbol: "xmark") }
                            .accessibilityLabel("Clear")
                            .padding(.bottom, 5)
                    }
                    Button {
                        let outgoing = trimmed
                        let outgoingFiles = files
                        draft.text = ""
                        files = []
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task {
                            if await !send(outgoing, outgoingFiles), draft.text.isEmpty, files.isEmpty {
                                draft.text = outgoing
                                files = outgoingFiles
                            }
                        }
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(canSend ? Theme.Colors.onAccent : Theme.Colors.textSecondary)
                            .frame(width: 34, height: 34)
                            .background(canSend ? Theme.Colors.accent : Theme.Colors.surfaceRaised, in: Circle())
                    }
                    .disabled(!canSend)
                    .accessibilityLabel("Send")
                    .padding(.bottom, 5)
                }
            }
            .padding(.horizontal, 6)
            .frame(minHeight: 46)
            .floatingGlass(cornerRadius: 23)
            .animation(.snappy(duration: 0.18), value: canSend)
        }
        .padding(.horizontal, Theme.Space.md)
        .padding(.top, Theme.Space.sm)
        .padding(.bottom, Theme.Space.sm)
        .onAppear {
            draft = ComposerDraft.load(chat: chatID)
            if let seeded = UserDefaults.standard.string(forKey: "draft"), draft.text.isEmpty { draft.text = seeded }   // screenshot hook
        }
        .onChange(of: draft) { _, new in new.save(chat: chatID) }
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: 8, matching: .images)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            Task {
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self), let file = AttachmentPrep.image(data, name: nil) {
                        files.append(file)
                    }
                }
            }
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { files.append(contentsOf: urls.compactMap(AttachmentPrep.file(at:))) }
        }
        .fullScreenCover(isPresented: $showCamera) {
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                CameraPicker { image in
                    if let data = image.jpegData(compressionQuality: 0.9), let file = AttachmentPrep.image(data, name: "photo.jpg") {
                        files.append(file)
                    }
                }
                .ignoresSafeArea()
            } else {
                ContentUnavailableView("No camera on this device", systemImage: "camera")
                    .onTapGesture { showCamera = false }
            }
        }
    }
}

private struct CircleIcon: View {
    let symbol: String

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 17, weight: .medium))
            .foregroundStyle(Theme.Colors.text)
            .frame(width: 34, height: 34)
            .background(Theme.Colors.surfaceRaised.opacity(0.7), in: Circle())
    }
}

private extension View {
    /// Glass on iOS 26, the nearest material before it.
    @ViewBuilder func floatingGlass(cornerRadius: CGFloat) -> some View {
        let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
        if #available(iOS 26.0, *) {
            // Tinted with the page colour so the placeholder stays readable over transcript text.
            self.glassEffect(.regular.tint(Theme.Colors.bg.opacity(0.6)), in: shape)
        } else {
            self.background(.regularMaterial, in: shape)
                .overlay(shape.strokeBorder(Theme.Colors.separator))
        }
    }
}

/// The chat's pinned messages. Tapping one scrolls to it when that part of the chat is loaded.
private struct PinsSheet: View {
    let pins: [PinnedMessage]
    let isLoaded: (String) -> Bool
    let open: (PinnedMessage) -> Void
    let unpin: (PinnedMessage) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List(pins) { pin in
                Button { open(pin) } label: {
                    VStack(alignment: .leading, spacing: Theme.Space.xs) {
                        HStack {
                            Text(pin.role == "user" ? "You" : "Reply").font(Theme.Fonts.caption.weight(.semibold))
                            if let date = pin.date { Text(messageTime(date)).font(Theme.Fonts.caption) }
                            Spacer()
                            if isLoaded(pin.key) { Image(systemName: "arrow.up.right").font(.caption) }
                        }
                        .foregroundStyle(Theme.Colors.textSecondary)
                        Text(pin.text).font(Theme.Fonts.small).foregroundStyle(Theme.Colors.text).lineLimit(6)
                    }
                }
                .swipeActions { Button("Unpin", systemImage: "pin.slash") { unpin(pin) }.tint(.gray) }
            }
            .navigationTitle("Pinned messages")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}
