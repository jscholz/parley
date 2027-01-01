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
    let audio: AudioServices
    @Binding var jumpKey: String?
    let showPresence: Bool
    let onShowPins: () -> Void
    /// (the chat forked from, the copy, its title, turns to undo in the copy)
    let onForked: (String, String, String, Int) -> Void
    let onNewChat: () -> Void
    // VERIFY-COMPILE: one lease per transcript view, stable across scene changes.
    @State private var viewerID = UUID().uuidString
    @State private var store: TranscriptStore
    @State private var actions: TranscriptActions
    @State private var composerHeight: CGFloat = 64
    @State private var jumpTo: Int?
    @State private var playback: CallPlayback?
    @State private var toolSteps: [ToolStep]?
    @State private var fetchingAround = false
    @State private var rewindTarget: Message?
    @State private var viewedImage: ViewedImage?
    /// Text handed back to the composer (a rewound message, to edit and re-send).
    @State private var restoredText: String?
    /// The transcript is following the newest rows; false once the user scrolls up to read.
    @State private var following = true
    @State private var returnToBottom = false
    /// The jump-to-latest button: shown when scrolled well up from the newest rows, with replies missed meanwhile.
    @State private var jump = TranscriptScroll.Jump()
    /// A passage to quote into the reply: written into the text at the caret as "> " lines (inline, 2026-12-15).
    @State private var quoteInsertion: String?

    /// The bar's title: the chat's saved title, or for a new chat its first message once sent.
    @State private var title: String
    @Environment(\.scenePhase) private var scenePhase
    @Environment(AttentionCenter.self) private var attention

    /// The chat's items, plus the meeting's line and card while one is being recorded into this chat.
    private var shownItems: [TranscriptItem] {
        var items = store.items
        let recorder = MeetingRecorder.shared
        if recorder.isBusy, recorder.chatID == chatID {
            items += TranscriptItem.recordingOverlay(items: store.items, captureID: recorder.captureID, title: recorder.title)
        }
        if !store.hasNewer, audio.call.speechChat == chatID {
            audio.call.live.overlay(&items)
        }
        if audio.call.isActive, audio.call.chatID == chatID, !audio.call.heard.isEmpty {
            items.append(.dictating(id: Int.max - 30, text: audio.call.heard))
        }
        return items
    }

    init(api: ParleyAPI, hub: LiveHub, route: ChatRoute, agentLabel: String, chats: ChatListStore, audio: AudioServices,
         jumpKey: Binding<String?>, showPresence: Bool, onShowPins: @escaping () -> Void,
         onForked: @escaping (String, String, String, Int) -> Void, onNewChat: @escaping () -> Void) {
        self.audio = audio
        self.onForked = onForked
        _jumpKey = jumpKey
        self.showPresence = showPresence
        self.onShowPins = onShowPins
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
            if shownItems.isEmpty {
                Group {
                    if isNew {
                        VStack(spacing: Theme.Space.xl) {
                            Greeting()
                            // One press from a cold launch: record a meeting into this new chat.
                            if !MeetingRecorder.shared.isBusy && !audio.call.isActive && audio.dictation.state == .idle {
                                MeetingStart(api: api) {
                                    audio.player.stop()
                                    Task { await MeetingRecorder.shared.start(linkedChat: chatID, newChat: true, styles: audio.call.styles, landing: true) }
                                }
                            }
                        }
                        .padding(.bottom, 80)
                    } else if let error = store.error {
                        ContentUnavailableView("Couldn't load this chat", systemImage: "exclamationmark.triangle", description: Text(error))
                    } else if !store.loadedOnce {
                        ProgressView()
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                // The list starts below navigation and runs under the floating composer; the keyboard still
                // shrinks it, and the composer's height is handed over as a bottom inset.
                TranscriptList(items: shownItems, hasMore: store.hasMore, bottomInset: composerHeight, actions: actions, jumpTo: $jumpTo,
                               hasNewer: store.hasNewer, onReachBottom: { Task { await store.loadNewer(api: api) } },
                               following: $following, returnToBottom: $returnToBottom, jump: $jump) {
                    Task { await store.loadOlder(api: api) }
                }
                .ignoresSafeArea(.container, edges: .bottom)
                if !store.hasNewer, !following, audio.call.isActive, audio.call.chatID == chatID {
                    // Scrolled up to read during a call: one tap returns to the words being dictated.
                    Button { returnToBottom = true } label: {
                        Label("Back to live", systemImage: "arrow.down").font(Theme.Fonts.small.weight(.semibold))
                            .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.sm)
                    }
                    .floatingGlass(cornerRadius: 20)
                    .tint(Theme.Colors.text)
                    .padding(.bottom, composerHeight + Theme.Space.sm)
                }
                if !store.hasNewer, jump.shown, !audio.call.isActive, !(showPresence && MeetingRecorder.shared.isRecording) {
                    // Scrolled well up (as the web app's round chevron button): one tap back to the newest rows. Not
                    // during a call or with the meeting's presence showing: those have their own controls here.
                    JumpToLatestButton(unseen: jump.unseen) { returnToBottom = true }
                        .padding(.bottom, composerHeight + Theme.Space.md)
                        .transition(.opacity.combined(with: .scale(scale: 0.9)))
                }
                if store.hasNewer {
                    // Reading further back (from a search hit or a pin): one tap returns to the newest message.
                    Button { Task { await store.jumpToLatest(api: api) } } label: {
                        Label("Latest", systemImage: "arrow.down").font(Theme.Fonts.small.weight(.semibold))
                            .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.sm)
                    }
                    .floatingGlass(cornerRadius: 20)
                    .tint(Theme.Colors.text)
                    .padding(.bottom, composerHeight + Theme.Space.sm)
                }
            }
            ComposerBar(chatID: chatID, placeholder: "Message \(agentLabel)", error: store.sendError ?? store.notice, api: api, audio: audio,
                        restoredText: $restoredText, quoteInsertion: $quoteInsertion, sharedDraft: chats.drafts[chatID],
                        onDraftChange: { text in Task { await chats.noteDraft(chatID, text: text, api: api) } },
                        onRecordMeeting: {
                            audio.player.stop()
                            // The transcript is filed in this chat; a chat with nothing in it yet is created for it.
                            Task { await MeetingRecorder.shared.start(linkedChat: chatID, newChat: store.items.isEmpty, styles: audio.call.styles, landing: true) }
                        }) { text, files, voice in
                if title.isEmpty { title = text.isEmpty ? "Attachment" : text }
                return await store.send(text, attachments: files, voice: voice, api: api)
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerHeight = $0 }
            if showPresence {
                PresenceOverlay(call: audio.call)
                    .padding(.bottom, composerHeight)
            }
        }
        .animation(.easeOut(duration: 0.15), value: jump.shown)
        .tint(Theme.Colors.accent)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text(title).font(Theme.Fonts.small.weight(.semibold)).lineLimit(1)
            }
            ToolbarItem(placement: .topBarTrailing) {
                ChatHeaderButtons(onPins: onShowPins, onNew: onNewChat,
                                  newChatDisabled: isNew && store.items.isEmpty)
            }
        }
        .sheet(isPresented: Binding(get: { toolSteps != nil }, set: { if !$0 { toolSteps = nil } })) {
            ToolStepsSheet(steps: toolSteps ?? [])
        }
        .sheet(item: $playback) { recording in
            CallPlayer(recording: recording, api: api, call: audio.call)
        }
        .fullScreenCover(item: $viewedImage) { ImageViewer(image: $0) }
        .confirmationDialog("Rewind to this message?", isPresented: Binding(get: { rewindTarget != nil }, set: { if !$0 { rewindTarget = nil } }),
                            titleVisibility: .visible, presenting: rewindTarget) { message in
            Button("Rewind", role: .destructive) {
                Task {
                    if await store.rewind(to: message, api: api) { restoredText = message.text }
                }
            }
        } message: { message in
            let later = max(0, store.rewindCount(to: message) - 1)
            Text(later == 0
                 ? "\(agentLabel) forgets this message and its reply. The text comes back to the composer so you can change it and send again."
                 : "\(agentLabel) forgets this message, its reply, and the \(later) later turn\(later == 1 ? "" : "s"). The text comes back to the composer so you can change it and send again.")
        }
        .onAppear {
            actions.showCall = { playback = $0 }
            actions.showTools = { toolSteps = $0 }
            actions.rewind = { rewindTarget = $0 }
            actions.quote = { message in quoteInsertion = message.text.trimmingCharacters(in: .whitespacesAndNewlines) }
            actions.quoteText = { quoteInsertion = $0 }
            actions.pendingApproval = { [attention] key in attention.approval(id: key) }
            actions.answerApproval = { [attention, api] approval, choice in
                Haptics.tap(.medium)
                Task { await attention.answer(approval, choice, api: api) }
            }
            actions.fork = { [store, api] message in
                let original = chatID
                Task { await store.fork(from: message, title: title.isEmpty ? "Chat" : title, api: api) { copy, forkTitle, undo in
                    onForked(original, copy, forkTitle, undo)
                } }
            }
            actions.showImage = { url, name in viewedImage = ViewedImage(url: url, name: name) }
            actions.audio = audio
            actions.togglePlay = { [audio, api, agentLabel, chatID] message in
                guard !audio.call.isActive else { return }
                audio.player.toggle(message, chat: chatID, api: api, voice: audio.voice, title: agentLabel)
            }
            takeJump()
        }
        .onChange(of: store.items.count) { takeJump() }
        .onChange(of: store.loadedOnce) { takeJump() }
        .onChange(of: jumpKey) { takeJump() }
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
                await api.reportVisibility(viewerID: viewerID, visible: false, chat: nil)
                return
            }
            if !store.items.isEmpty { await store.refresh(api: api) }
            while !Task.isCancelled {
                if !store.items.isEmpty {
                    await api.reportVisibility(viewerID: viewerID, visible: true, chat: chatID)
                    await chats.markSeen(chatID, api: api)
                }
                try? await Task.sleep(for: .seconds(8))
            }
        }
        .onDisappear {
            audio.dictation.cancel()
            hub.stopListening(chat: chatID)
            Task { await api.reportVisibility(viewerID: viewerID, visible: false, chat: nil) }
        }
    }

    /// Scroll to the message asked for (a pin or a search hit). If it is not in the loaded rows, load the part of
    /// the chat around it first.
    private func takeJump() {
        guard let key = jumpKey else { return }
        if let id = store.itemID(forKey: key) {
            jumpKey = nil
            // Give the list a moment to lay the rows out before scrolling to one.
            Task { try? await Task.sleep(for: .milliseconds(150)); jumpTo = id }
        } else if store.loadedOnce, !fetchingAround {
            fetchingAround = true
            Task {
                let found = await store.loadAround(key, api: api)
                fetchingAround = false
                if !found { jumpKey = nil } else { takeJump() }
            }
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

private extension View {
    func speechOutline(_ provisional: Bool) -> some View {
        self.overlay {
            if provisional {
                RoundedRectangle(cornerRadius: Theme.Radius.bubble)
                    .strokeBorder(Theme.Colors.accent.opacity(0.5), style: StrokeStyle(lineWidth: 1, dash: [5, 4]))
            }
        }
    }
}

struct TranscriptItemView: View {
    let item: TranscriptItem
    @Environment(TranscriptActions.self) private var actions

    var body: some View {
        switch item {
        case .spoken(let message, let role):
            let user = role == "user"
            VStack(alignment: user ? .trailing : .leading, spacing: Theme.Space.xs) {
                HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                    if !user { Image(systemName: "waveform").font(.caption).foregroundStyle(Theme.Colors.textSecondary).accessibilityLabel(agentRoleLabel()) }
                    MessageText(markdown: message.text, plain: true) { actions.quoteText($0) }
                    if let verdict = message.verdict { VerdictMark(verdict: verdict) }
                    if message.interrupted { Text("cut off").font(.caption2).foregroundStyle(Theme.Colors.textSecondary) }
                }
                .padding(.horizontal, Theme.Space.lg).padding(.vertical, 10)
                .background(Theme.Colors.userBubble.opacity(user ? 1 : 0.55), in: RoundedRectangle(cornerRadius: Theme.Radius.bubble))
                .speechOutline(message.pending)
                if !message.pending { MessageActions(message: message, role: role) }
            }
            .frame(maxWidth: .infinity, alignment: user ? .trailing : .leading)
            .padding(user ? .leading : .trailing, 56)
        case .user(let message):
            VStack(alignment: .trailing, spacing: Theme.Space.xs) {
                if !message.attachments.isEmpty {
                    AttachmentGrid(files: message.attachments, api: actions.api) { url, name in actions.showImage(url, name) }
                }
                if !message.text.isEmpty {
                    MessageText(markdown: message.text, plain: true) { actions.quoteText($0) }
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
                    AgentReply(text: message.text) { actions.quoteText($0) }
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
                    AgentReply(text: message.text) { actions.quoteText($0) }
                    if !message.pending { MessageActions(message: message, role: "assistant") }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        case .tools(_, let steps):
            ToolRunView(steps: steps) { actions.showTools(steps) }
        case .working:
            WorkingMark().frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, Theme.Space.xs)
        case .approval(_, let key, let text, let date):
            InlineApproval(text: text, date: date, pending: key.flatMap { actions.pendingApproval($0) }) { choice in
                if let key, let approval = actions.pendingApproval(key) { actions.answerApproval(approval, choice) }
            }
        case .dictating(_, let text):
            VStack(alignment: .trailing, spacing: Theme.Space.xs) {
                Text(text).font(.system(size: TextSize.points)).foregroundStyle(Theme.Colors.text)
                    .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.md)
                    .background(Theme.Colors.userBubble.opacity(0.5), in: RoundedRectangle(cornerRadius: Theme.Radius.bubble))
                    .speechOutline(true)
                Label("Dictating · not sent", systemImage: "waveform").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
            .padding(.leading, 48)
            .padding(.vertical, Theme.Space.xs)
        case .liveAsk(_, let ask):
            LiveAskView(ask: ask, api: actions.api) { url, name in actions.showImage(url, name) }
        case .parleyNote(_, let text, let label, _):
            ParleyNote(text: text, label: label)
        case .note(_, let text):
            Text(text).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, Theme.Space.xs)
        case .artifact(_, let key, let artifact, let date):
            ArtifactCard(artifact: artifact) {
                if artifact.isCall {
                    if let id = artifact.captureID { actions.showCall(CallPlayback(id: id, card: artifact)) }
                } else {
                    DocOpener.shared.open(artifact.shelfDoc(chat: actions.store.chatID, date: date, card: key))
                }
            }
            .disabled(artifact.isCall && artifact.captureID == nil)
        }
    }
}

/// Photos and files sent with a message.
private struct AttachmentGrid: View {
    let files: [RowAttachment]
    let api: ParleyAPI
    var open: (URL, String?) -> Void = { _, _ in }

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
                    .contentShape(Rectangle())
                    .onTapGesture {
                        // The full image, not the thumbnail, unless only the thumbnail is something a phone can draw.
                        let type = file.mimeType ?? ""
                        let drawable = type.contains("jp") || type.contains("png") || type.contains("gif") || type.contains("webp")
                        let chosen: String = (drawable ? file.url : file.thumbUrl) ?? path
                        if let target = api.absolute(chosen) { open(target, file.fileName) }
                    }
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
                DeliveryMark(delivery: message.delivery)
                Text(message.delivery == .accepted ? "Sent" : "Sending…").font(.caption2)
            } else {
                Button {
                    UIPasteboard.general.string = message.text
                    Haptics.tap()
                    copied = true
                    Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                }
                .accessibilityLabel("Copy")
                // Your own messages keep Pin in the ⋯ menu (web↔iPhone spec, 2026-12-16); replies show it inline.
                if message.key != nil, role == "assistant" {
                    let pinned = actions.isPinned(message)
                    Button { actions.togglePin(message, role: role) } label: {
                        // Messages are SAVED (a bookmark, one tap); chats are PINNED (2026-12-18: one glyph had meant both).
                        Image(systemName: pinned ? "bookmark.fill" : "bookmark").foregroundStyle(pinned ? Theme.Colors.accent : Theme.Colors.textSecondary)
                    }
                    .accessibilityLabel(pinned ? "Remove from saved" : "Save")
                }
                if role == "assistant", let player = actions.audio?.player {
                    let current = player.playingID == message.id
                    Button { actions.togglePlay(message) } label: {
                        if current && player.loading {
                            ProgressView().controlSize(.mini)
                        } else {
                            Image(systemName: current && !player.paused ? "pause.fill" : "play")
                                .foregroundStyle(current ? Theme.Colors.accent : Theme.Colors.textSecondary)
                        }
                    }
                    .frame(width: 18)
                    .accessibilityLabel(current && !player.paused ? "Pause reading" : "Read aloud")
                    if current {
                        // Playhead: drag or tap to move through the reply; the cross stops.
                        Scrubber(progress: player.progress) { player.seek(to: $0) }
                            .frame(width: 90, height: 18)
                        Button { player.stop() } label: { Image(systemName: "xmark") }
                            .accessibilityLabel("Stop reading")
                    }
                }
                if role == "assistant", message.date != nil {
                    Button {
                        Haptics.tap()
                        actions.markUnreadFrom(message.date)
                        markedUnread = true
                        Task { try? await Task.sleep(for: .seconds(1.5)); markedUnread = false }
                    } label: {
                        Image(systemName: markedUnread ? "checkmark" : "envelope.badge")
                    }
                    .accessibilityLabel("Mark unread from here")
                }
                if message.key != nil {
                    if role == "user" {
                        // Two things, one of them destructive: behind a menu.
                        let pinned = actions.isPinned(message)
                        Menu {
                            Button(pinned ? "Remove from saved" : "Save", systemImage: pinned ? "bookmark.slash" : "bookmark") { actions.togglePin(message, role: role) }
                            Button("Quote in reply", systemImage: "text.quote") { actions.quote(message) }
                            Button("Fork from here", systemImage: "arrow.triangle.branch") { actions.fork(message) }
                            Button("Rewind to here", systemImage: "arrow.uturn.backward", role: .destructive) { actions.rewind(message) }
                        } label: {
                            Image(systemName: "ellipsis").frame(width: 18, height: 18).contentShape(Rectangle())
                        }
                        .accessibilityLabel("Save, quote, fork or rewind")
                    } else {
                        Menu {
                            Button("Quote in reply", systemImage: "text.quote") { actions.quote(message) }
                            Button("Fork from here", systemImage: "arrow.triangle.branch") { actions.fork(message) }
                        } label: {
                            Image(systemName: "ellipsis").frame(width: 18, height: 18).contentShape(Rectangle())
                        }
                        .accessibilityLabel("Quote or fork")
                    }
                }
                if role == "user", message.key != nil, actions.isPinned(message) {
                    Image(systemName: "bookmark.fill").font(.caption2).foregroundStyle(Theme.Colors.accent).accessibilityLabel("Saved")
                }
                if role == "user" { DeliveryMark(delivery: message.delivery) }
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

/// How far one of the user's messages has got: a clock while leaving, one tick once the server has it, two once it
/// is saved, two in the accent colour once the agent has started on it.
private struct DeliveryMark: View {
    let delivery: Message.Delivery?

    var body: some View {
        switch delivery {
        case .sending:
            Image(systemName: "clock").accessibilityLabel("Sending")
        case .accepted:
            Image(systemName: "checkmark").accessibilityLabel("Sent")
        case .delivered:
            ticks.accessibilityLabel("Delivered")
        case .seen:
            ticks.foregroundStyle(Theme.Colors.accent).accessibilityLabel("Seen by the agent")
        case nil:
            EmptyView()
        }
    }

    private var ticks: some View {
        HStack(spacing: -5) {
            Image(systemName: "checkmark")
            Image(systemName: "checkmark")
        }
        .font(.system(size: 11, weight: .semibold))
    }
}

struct ViewedImage: Identifiable {
    let url: URL
    let name: String?
    var id: URL { url }
}

/// A photo full screen: pinch to zoom, drag to move when zoomed, double-tap to toggle, share from the corner.
private struct ImageViewer: View {
    let image: ViewedImage
    @State private var scale: CGFloat = 1
    @State private var base: CGFloat = 1
    @State private var offset: CGSize = .zero
    @State private var baseOffset: CGSize = .zero
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            AsyncImage(url: image.url) { phase in
                if let picture = phase.image {
                    picture.resizable().scaledToFit()
                        .scaleEffect(scale)
                        .offset(offset)
                        .gesture(MagnifyGesture()
                            .onChanged { scale = max(1, min(6, base * $0.magnification)) }
                            .onEnded { _ in
                                base = scale
                                if scale == 1 { withAnimation(.snappy) { offset = .zero; baseOffset = .zero } }
                            })
                        .simultaneousGesture(DragGesture()
                            .onChanged { value in
                                guard scale > 1 else { return }
                                offset = CGSize(width: baseOffset.width + value.translation.width, height: baseOffset.height + value.translation.height)
                            }
                            .onEnded { value in
                                if scale > 1 { baseOffset = offset } else if abs(value.translation.height) > 120 { dismiss() }
                            })
                        .onTapGesture(count: 2) {
                            withAnimation(.snappy) {
                                scale = scale > 1 ? 1 : 2.5
                                base = scale
                                offset = .zero
                                baseOffset = .zero
                            }
                        }
                } else if phase.error != nil {
                    ContentUnavailableView("Couldn't load the image", systemImage: "photo").foregroundStyle(.white)
                } else {
                    ProgressView().tint(.white)
                }
            }
            .ignoresSafeArea()
        }
        .overlay(alignment: .top) {
            HStack {
                Button { dismiss() } label: { Image(systemName: "xmark").font(.system(size: 17, weight: .semibold)).frame(width: 44, height: 44) }
                    .accessibilityLabel("Close")
                Spacer()
                ShareLink(item: image.url) { Image(systemName: "square.and.arrow.up").font(.system(size: 17, weight: .semibold)).frame(width: 44, height: 44) }
            }
            .tint(.white)
            .padding(.horizontal, Theme.Space.sm)
        }
        .statusBarHidden()
    }
}

/// One line for a run of tool steps; tap to see what each one did.
private struct ToolRunView: View {
    let steps: [ToolStep]
    let open: () -> Void

    private var summary: String {
        var seen: [String] = []
        for step in steps where !seen.contains(step.name) { seen.append(step.name) }
        let shown = seen.prefix(3).joined(separator: ", ")
        let more = seen.count > 3 ? " +\(seen.count - 3)" : ""
        return steps.count == 1 ? shown : "\(steps.count) steps · \(shown)\(more)"
    }

    var body: some View {
        ToolActivityRow(summary: summary, open: open)
    }
}

private struct VerdictMark: View {
    let verdict: LiveVerdict

    var body: some View {
        switch verdict {
        case .confirmed:
            Image(systemName: "checkmark").foregroundStyle(Theme.Colors.textSecondary)
                .accessibilityLabel("Confirmed")
        case .corrected(let correction):
            Image(systemName: "xmark.circle.fill").foregroundStyle(Theme.Colors.danger)
                .accessibilityLabel("Corrected. " + correction)
        }
    }
}

private struct LiveAskView: View {
    let ask: LiveAsk
    let api: ParleyAPI
    var open: (URL, String?) -> Void = { _, _ in }
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            ToolActivityRow(summary: ask.summary(), verdict: ask.verdict, expanded: expanded) {
                withAnimation(.snappy) { expanded.toggle() }
            }
            if expanded {
                // What the agent was given, then how it went (same sections as the web row).
                let sections = ask.sections
                VStack(alignment: .leading, spacing: Theme.Space.sm) {
                    LiveAskSection(title: "Request") { Text(sections.request).textSelection(.enabled) }
                    LiveAskSection(title: "Context from the call") {
                        if sections.context.isEmpty {
                            Text("None").foregroundStyle(Theme.Colors.textSecondary)
                        } else {
                            Text(sections.context.joined(separator: "\n")).textSelection(.enabled)
                        }
                    }
                    LiveAskSection(title: "Camera") {
                        Text(sections.camera).foregroundStyle(sections.camera == "None" ? Theme.Colors.textSecondary : Theme.Colors.text)
                        if !ask.frames.isEmpty { AttachmentGrid(files: ask.frames, api: api, open: open) }
                    }
                    LiveAskSection(title: "Outcome") { Text(([sections.outcome] + sections.notes).joined(separator: "\n")) }
                    if let spoken = sections.spoken {
                        LiveAskSection(title: "Spoken") { Text(spoken).textSelection(.enabled) }
                    }
                    ForEach(Array(ask.tools.enumerated()), id: \.element.id) { index, step in
                        ToolStepDetail(index: index, step: step)
                    }
                    if let reply = ask.reply, !reply.isEmpty {
                        AgentReply(text: reply)
                    }
                    if let verdict = ask.verdict {
                        HStack(alignment: .firstTextBaseline) {
                            VerdictMark(verdict: verdict)
                            switch verdict {
                            case .confirmed: Text("Confirmed")
                            case .corrected(let correction): Text(correction).textSelection(.enabled)
                            }
                        }
                    }
                }
                .font(Theme.Fonts.small)
                .padding(.leading, Theme.Space.lg)
            }
        }
    }
}

// VERIFY-COMPILE: one titled block of the expanded hand-over.
private struct LiveAskSection<Content: View>: View {
    let title: String
    @ViewBuilder let content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(Theme.Fonts.caption.weight(.semibold)).foregroundStyle(Theme.Colors.textSecondary)
                .textCase(.uppercase)
            content()
        }
    }
}

private struct ToolActivityRow: View {
    let summary: String
    var verdict: LiveVerdict? = nil
    var expanded = false
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: Theme.Space.sm) {
                Image(systemName: "wrench.and.screwdriver")
                Text(summary).lineLimit(1)
                if let verdict { VerdictMark(verdict: verdict) }
                Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold))
                    .rotationEffect(.degrees(expanded ? 90 : 0))
            }
            .font(Theme.Fonts.caption)
            .foregroundStyle(Theme.Colors.textSecondary)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// VERIFY-COMPILE: Shared by the sheet and the expanded hand-over.
private struct ToolStepDetail: View {
    let index: Int
    let step: ToolStep

    var body: some View {
        DisclosureGroup {
            if let result = step.result {
                Text(result + (step.truncated ? "\n…" : ""))
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(Theme.Colors.textSecondary)
                    .textSelection(.enabled)
            } else {
                Text("No output yet.").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
            }
        } label: {
            VStack(alignment: .leading, spacing: 3) {
                Text("\(index + 1). \(step.name)").font(Theme.Fonts.small.weight(.semibold))
                if !step.argumentSummary.isEmpty {
                    Text(step.argumentSummary).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(3)
                }
            }
        }
    }
}

/// What the agent did between two messages: each tool, what it was asked, and the start of what came back.
private struct ToolStepsSheet: View {
    let steps: [ToolStep]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List(Array(steps.enumerated()), id: \.element.id) { index, step in
                ToolStepDetail(index: index, step: step)
            }
            .navigationTitle(steps.count == 1 ? "1 step" : "\(steps.count) steps")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .tint(Theme.Colors.accent)
        .presentationDetents([.medium, .large])
    }
}

extension MarkdownUI.Theme {
    /// Body text in the system font at the reader's text size; monospace only for code.
    static var parley: MarkdownUI.Theme { MarkdownUI.Theme()
        .text {
            ForegroundColor(Theme.Colors.text)
            FontSize(TextSize.points)
        }
        .link { ForegroundColor(Theme.Colors.accent) }
        .strong { FontWeight(.semibold) }
        .paragraph { configuration in
            configuration.label.relativeLineSpacing(.em(0.26)).markdownMargin(top: 0, bottom: 16)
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
            configuration.label.markdownMargin(top: .em(0.4))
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
            // Tables in messages, documents and saved messages are drawn by `MarkdownTableView`; this styling is
            // only a fallback. No sideways scroll view or fixed cell widths: those measured rows one line tall and
            // then wrapped them, so rows overlapped (2026-12-27).
            configuration.label
                .fixedSize(horizontal: false, vertical: true)
                .markdownTableBorderStyle(.init(color: Theme.Colors.separator))
                .markdownTableBackgroundStyle(.alternatingRows(Color.clear, Theme.Colors.surface))
                .markdownMargin(top: 8, bottom: 14)
        }
        .tableCell { configuration in
            configuration.label
                .markdownTextStyle { if configuration.row == 0 { FontWeight(.semibold) } }
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, 7)
                .padding(.horizontal, 11)
        }
    }
}

private struct MicPressStyle: ButtonStyle {
    let start: () -> Void
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.onChange(of: configuration.isPressed) { _, pressed in
            if pressed { start() }
        }
    }
}

struct ComposerVoiceButtons: View {
    let call: CallSession
    let recording: Bool
    let showCallButton: Bool
    let dictate: () -> Void
    let start: () -> Void

    var body: some View {
        if call.realtimeActive {
            CallMuteButton(call: call)
        } else {
            // Touch down starts capture. Keep the button action for accessibility activation.
            Button(action: dictate) { BareIcon(symbol: "mic") }
                .buttonStyle(MicPressStyle(start: dictate))
                .disabled(call.isActive || recording)
                .accessibilityLabel("Dictate")
        }
        if showCallButton { CallButton(call: call, start: start) }
    }
}

struct ComposerRow<Options: View, Buttons: View, DictationContent: View>: View {
    @Binding var files: [OutgoingAttachment]
    @Binding var text: String
    @Binding var focused: Bool
    @Binding var quoteInsertion: String?
    var caret: ComposerCaret?
    @Binding var wraps: Bool
    let placeholder: String
    let dictating: Bool
    let expanded: Bool
    @State private var showingMeetingOptions = false
    var meetingAPI: ParleyAPI? = nil
    var onRecordMeeting: () -> Void = {}
    @ViewBuilder let menu: () -> Options
    @ViewBuilder let trailingButtons: () -> Buttons
    @ViewBuilder let dictationRow: () -> DictationContent

    private var attachMenu: some View {
        Menu {
            menu()
            if meetingAPI != nil && !MeetingRecorder.shared.isBusy && !CallSession.inProgress {
                Divider()
                // Two touches to record with the current settings; the options are one row further.
                Button("Record a meeting", systemImage: "record.circle") {
                    focused = false
                    onRecordMeeting()
                }
                .disabled(dictating)
                Button("Meeting options", systemImage: "slider.horizontal.3") { showingMeetingOptions = true }
            }
        } label: {
            BareIcon(symbol: "plus")
        }
        .accessibilityLabel("Attach")
        .refreshMeetingMenu(api: meetingAPI)
        .menuPopover(isPresented: $showingMeetingOptions) {
            if let api = meetingAPI {
                MeetingStartOptions(api: api)
                MeetingStartAction {
                    showingMeetingOptions = false
                    focused = false
                    onRecordMeeting()
                }
                .disabled(MeetingRecorder.shared.isBusy || CallSession.inProgress || dictating)
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !files.isEmpty {
                AttachmentChips(files: files) { file in files.removeAll { $0.id == file.id } }
            }
            HStack(alignment: .bottom, spacing: Theme.Space.xs) {
                // While dictating the text box stays where it is and stays editable (2026-12-17, as in
                // Claude's app): only the buttons around it change, to the recording row below. Once the text
                // wraps, it takes the full width and the buttons move to a row under it (2026-12-18, as Claude,
                // ChatGPT and the web composer do); back to one row when the text is cleared. The text box
                // stays the same view throughout (keyboard and caret untouched).
                if !dictating && !expanded { attachMenu }
                // A native text view rather than SwiftUI's text field, so that pasting an image or a file works
                // (it becomes an attachment), as in Claude, WhatsApp and the web composer.
                ComposerTextView(text: $text, focused: $focused, insertion: $quoteInsertion, caret: caret,
                                 multiline: $wraps, placeholder: placeholder) { pasted in
                    Haptics.tap()
                    files.append(contentsOf: pasted)
                }
                .padding(.horizontal, Theme.Space.xs)
                .padding(.leading, dictating || expanded ? Theme.Space.sm : 0)
                if !dictating && !expanded { trailingButtons() }
            }
            if expanded && !dictating {
                HStack(spacing: Theme.Space.xs) {
                    attachMenu
                    Spacer(minLength: 0)
                    trailingButtons()
                }
            }
            dictationRow()
        }
        .padding(.horizontal, Theme.Space.sm)
        .frame(minHeight: 52)
        .floatingGlass(cornerRadius: Theme.Radius.composer)
    }
}

/// A floating pill that grows with the text: attach on the left, camera and send on the right. Send is always
/// there, grey until there is something to send.
private struct ComposerBar: View {
    let chatID: String
    let placeholder: String
    let error: String?
    let api: ParleyAPI
    let audio: AudioServices
    /// Text to put back in the composer (after whatever is there); cleared once taken.
    @Binding var restoredText: String?
    /// Quoted passages, shown as blocks above the text box (as Claude does).
    @Binding var quoteInsertion: String?
    /// The draft for this chat saved from another device, if any.
    var sharedDraft: String? = nil
    /// Called a moment after the text stops changing, to share the draft with the other devices.
    var onDraftChange: (String) -> Void = { _ in }
    /// Start recording a meeting into this chat.
    var onRecordMeeting: () -> Void = {}
    /// Text, files, and whether the text was dictated.
    let send: (String, [OutgoingAttachment], Bool) async -> Bool
    /// The draft holds words that came from dictation and have not been sent yet.
    @State private var dictated = false
    @State private var micStart = DictationStart()
    /// Where the caret was, so dictation lands there (the text box is swapped for the recording bar meanwhile).
    @State private var caret = ComposerCaret()
    @State private var loadedDraft = false
    @State private var lastShared = ""
    /// The text and its undo buffer, kept per chat across launches.
    @State private var draft = ComposerDraft()
    private var text: String { draft.text }
    @State private var files: [OutgoingAttachment] = []
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showPhotos = false
    @State private var showFiles = false
    @State private var showCamera = false
    @State private var focused = false
    /// The text box reports whether its text wraps; once it does the composer is two rows until emptied.
    @State private var wraps = false
    @State private var expanded = false

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var canSend: Bool { !trimmed.isEmpty || !files.isEmpty }
    private var showCallButton: Bool {
        audio.call.realtimeActive || (!canSend && !audio.call.isActive && !MeetingRecorder.shared.isRecording && !audio.call.styles.isEmpty)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xs) {
            if let error {
                Text(error).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).padding(.horizontal, Theme.Space.md)
            }
            if let problem = audio.dictation.error {
                Text(problem).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger).padding(.horizontal, Theme.Space.md)
            }
            if let problem = MeetingRecorder.shared.error {
                Text(problem).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger).padding(.horizontal, Theme.Space.md)
            }
            if let problem = audio.call.error {
                HStack {
                    Text(problem).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger)
                    Button("Dismiss") { audio.call.dismissError() }
                }.padding(.horizontal, Theme.Space.md)
            }
            if audio.call.realtimeActive {
                RealtimeNotices(call: audio.call)
            } else if audio.call.isActive && audio.call.chatID == chatID {
                CallBar(call: audio.call).floatingGlass(cornerRadius: Theme.Radius.composer)
            }
            if !audio.call.isActive || audio.call.chatID != chatID || audio.call.transport == .duplex {
                ComposerRow(files: $files, text: $draft.text, focused: $focused,
                            quoteInsertion: $quoteInsertion, caret: caret, wraps: $wraps, placeholder: placeholder,
                            dictating: dictating, expanded: expanded, meetingAPI: api,
                            onRecordMeeting: onRecordMeeting, menu: { attachmentOptions },
                            trailingButtons: { trailingButtons }) {
                    if dictating {
                        DictationRow(levels: audio.dictation.levels,
                                     since: dictationSince,
                                     status: dictationStatus, offline: audio.dictation.link?.offline == true,
                                     cancel: cancelDictation, stop: { stopDictation(send: false) }, send: { stopDictation(send: true) })
                    }
                }
                .animation(.snappy(duration: 0.18), value: canSend)
            }
        }
        .padding(.horizontal, Theme.Space.md)
        .padding(.top, Theme.Space.sm)
        .padding(.bottom, Theme.Space.sm)
        .onAppear {
            audio.dictation.prepareCue()
            draft = ComposerDraft.load(chat: chatID)
            // Nothing typed here, but a draft was left on another device: pick it up.
            if draft.text.isEmpty, let sharedDraft, !sharedDraft.isEmpty { draft.text = sharedDraft }
            lastShared = draft.text
            loadedDraft = true
            if let seeded = UserDefaults.standard.string(forKey: "draft"), draft.text.isEmpty { draft.text = seeded }   // screenshot hook
            // A call in this chat ended (or dropped) while another chat was on screen: its words are waiting.
            if audio.call.leftover?.chat == chatID, let text = audio.call.takeLeftover() {
                draft.text = draft.text.isEmpty ? text : draft.text + "\n\n" + text
                dictated = true
            }
            // Test hook: `-call YES` starts a hands-free call as soon as the chat opens.
            if UserDefaults.standard.bool(forKey: "call"), !audio.call.isActive {
                Task { await audio.call.start(chat: chatID, api: api, voice: audio.voice, keyterms: audio.keyterms) }
            }
        }
        .onChange(of: audio.dictation.state) { _, state in
            if state == .idle { audio.dictation.prepareCue() }
        }
        .onChange(of: wraps) { _, now in if now { expanded = true } }
        .onChange(of: draft.text) { _, text in if text.isEmpty { expanded = false } }
        .onChange(of: draft) { old, new in
            // A newline typed at the end of a list or quote line continues it (cheap: only when the text grew by "\n").
            if new.text.count == old.text.count + 1, let continued = ComposerMarkdown.continueList(old: old.text, new: new.text) {
                draft.text = continued
                return
            }
            new.save(chat: chatID)
        }
        // Leaving the chat before the pause below has passed: share the draft now, or it is missing from the chat
        // list's "Draft:" line and from the other devices (2026-12-17).
        .onDisappear {
            cancelDictation()
            if loadedDraft, UserDefaults.standard.string(forKey: "draft") == nil, draft.text != lastShared {
                lastShared = draft.text
                onDraftChange(draft.text)
            }
        }
        // Share the draft with the other devices once typing pauses (also when it is emptied by a send or a clear).
        .task(id: draft.text) {
            // Never share a draft seeded by the `-draft` screenshot hook: it would land in the real chat on every
            // device (2026-12-15 a simulator screenshot overwrote a real chat's draft).
            guard loadedDraft, UserDefaults.standard.string(forKey: "draft") == nil else { return }
            try? await Task.sleep(for: .milliseconds(900))
            if !Task.isCancelled, draft.text != lastShared {
                lastShared = draft.text
                onDraftChange(draft.text)
            }
        }
        // A call in this chat ended with words not sent: they become the draft here, to edit, send or discard.
        .onChange(of: audio.call.leftover?.text) { _, _ in
            guard audio.call.leftover?.chat == chatID, let text = audio.call.takeLeftover() else { return }
            let existing = draft.text.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
            draft.text = existing.isEmpty ? text : existing + "\n\n" + text
            dictated = true
        }
        .onChange(of: restoredText) { _, text in
            guard let text, !text.isEmpty else { return }
            let existing = draft.text.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
            draft.text = existing.isEmpty ? text : existing + "\n\n" + text
            restoredText = nil
        }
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
        .task { await MeetingRecorder.shared.agent.loadSpeakMode(api: api) }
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

/// A composer control: the glyph alone, with a comfortable touch area and no button plate.
private extension ComposerBar {
    func submit() {
        let outgoing = trimmed
        let typed = trimmed
        let outgoingFiles = files
        let wasDictated = dictated
        draft.text = ""
        files = []
        dictated = false
        Haptics.tap()
        Task {
            if await !send(outgoing, outgoingFiles, wasDictated), draft.text.isEmpty, files.isEmpty {
                draft.text = typed
                files = outgoingFiles
                dictated = wasDictated
            }
        }
    }

    /// Attachment actions above the meeting entry in the + menu.
    @ViewBuilder var attachmentOptions: some View {
        Button("Camera", systemImage: "camera") { showCamera = true }
            .disabled(audio.call.camera.busy || MeetingRecorder.shared.isRecording)
        Button("Photos", systemImage: "photo.on.rectangle") { showPhotos = true }
        Button("Files", systemImage: "folder") { showFiles = true }
    }

    /// Clear (or restore), the mic, and send — or, with nothing to send, a hands-free call.
    @ViewBuilder var trailingButtons: some View {
        if trimmed.isEmpty {
            if draft.canRestore {
                // Undo for the clear button: brings the cleared text back, however long ago.
                Button {
                    Haptics.tap()
                    _ = draft.restore()
                } label: { BareIcon(symbol: "arrow.uturn.backward") }
                    .accessibilityLabel("Restore cleared text")
            }
        } else {
            Button {
                Haptics.tap()
                _ = draft.clear()
            } label: { BareIcon(symbol: "xmark") }
                .accessibilityLabel("Clear")
        }
        // Always there, text or not: typing, pasting and dictating interleave (2026-12-17); the words land where
        // the caret was.
        ComposerVoiceButtons(call: audio.call, recording: MeetingRecorder.shared.isRecording,
                             showCallButton: showCallButton, dictate: startDictation) {
            audio.player.stop()
            MeetingAudio.shared.stop()
            focused = false
            Task { await audio.call.start(chat: chatID, api: api, voice: audio.voice, keyterms: audio.keyterms) }
        }
        if canSend || !showCallButton {
            Button {
                submit()
            } label: {
                // The one filled control: grey until there is something to send, then the accent.
                Image(systemName: "arrow.up.circle.fill")
                    .font(.system(size: 30))
                    .symbolRenderingMode(.palette)
                    .foregroundStyle(canSend ? Theme.Colors.onAccent : Theme.Colors.bg,
                                     canSend ? Theme.Colors.accent : Theme.Colors.textSecondary.opacity(0.6))
                    .frame(width: 40, height: 44)
            }
            .disabled(!canSend)
            .accessibilityLabel("Send")
        }
    }

    /// Dictating, live or recorded: the text box stays, the recording row replaces the buttons.
    var dictating: Bool { audio.dictation.state != .idle }

    var dictationSince: Date {
        if case .recording(let since) = audio.dictation.state { return since }
        return Date()
    }

    var dictationStatus: String? {
        audio.dictation.state == .transcribing ? "Transcribing…" : nil
    }

    func startDictation() {
        let touched = ProcessInfo.processInfo.systemUptime
        guard audio.dictation.state == .idle, !audio.dictation.starting else { return }
        audio.player.stop()
        micStart.schedule {
            let link = audio.call.liveTranscription ? DictationLink() : nil
            await audio.dictation.start(touched: touched, live: link)
            guard !Task.isCancelled, audio.dictation.isRecording else { return }
            audio.dictation.onCaptureFailure = { stopDictation(send: false) }
            guard let link, audio.dictation.link === link else { return }
            caret.view?.beginLive(at: caret.location)
            let vocabulary = Set(audio.keyterms)
            link.onRestart = { [weak view = caret.view, weak link] in
                guard let view, view.canReplayDictation else { link?.onWords = nil; return }
                view.restartLive()
            }
            link.onWords = { [weak view = caret.view] words, final in
                view?.liveWords(words, final: final, vocabulary: vocabulary)
            }
            link.start(api: api, chat: chatID, terms: audio.keyterms, twoPass: audio.dictationTwoPass)
        }
    }

    func stopDictation(send: Bool) {
        guard audio.dictation.isRecording else { return }
        if audio.dictation.link != nil {
            Task {
                guard audio.dictation.isRecording else { return }
                let words = await audio.dictation.finish(api: api, keyterms: audio.keyterms) {
                    caret.view?.canReplayDictation == true
                }
                if let words {
                    caret.view?.replaceDictated(with: words, vocabulary: Set(audio.keyterms))
                    dictated = true
                }
                let edited = caret.view?.hasEditedDictation == true
                caret.view?.endLive(keepInterim: words == nil)
                if send && (words != nil || edited) { submit() }
            }
        } else {
            Task { await takeDictation(sendNow: send) }
        }
    }

    func cancelDictation() {
        micStart.cancel()
        caret.view?.cancelLive()
        audio.dictation.cancel()
    }

    func takeDictation(sendNow: Bool) async {
        guard let words = await audio.dictation.finish(api: api, keyterms: audio.keyterms) else { return }
        let r = ComposerMarkdown.insertDictation(words, into: draft.text, at: caret.location, vocabulary: Set(audio.keyterms))
        caret.place = r.caret
        draft.text = r.text
        dictated = true
        if sendNow { submit() }
    }
}

/// The row under the text box while dictating (as in Claude's app): discard, the waveform and a timer, stop (the
/// words stay in the text box), send.
private struct DictationRow: View {
    let levels: [Double]
    let since: Date
    let status: String?
    let offline: Bool
    let cancel: () -> Void
    let stop: () -> Void
    let send: () -> Void

    var body: some View {
        HStack(spacing: Theme.Space.sm) {
            Button(action: cancel) { BareIcon(symbol: "xmark") }.accessibilityLabel("Cancel dictation")
            if let status {
                ProgressView().controlSize(.small)
                Text(status).font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary)
                Spacer()
            } else {
                VStack(spacing: 0) {
                    Waveform(levels: levels).frame(maxWidth: .infinity, minHeight: 26, maxHeight: 26)
                    if offline {
                        Text("Offline, still recording").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                    }
                }
                Text(since, style: .timer).font(Theme.Fonts.small.monospacedDigit()).foregroundStyle(Theme.Colors.textSecondary)
            }
            Button(action: stop) {
                Image(systemName: "stop.fill").font(.system(size: 14, weight: .semibold)).frame(width: 36, height: 36)
                    .background(Theme.Colors.surfaceRaised, in: Circle())
            }
            .accessibilityLabel("Stop dictating")
            .disabled(status != nil)
            .opacity(status == nil ? 1 : 0.4)
            Button(action: send) {
                Image(systemName: "arrow.up.circle.fill").font(.system(size: 30)).symbolRenderingMode(.palette)
                    .foregroundStyle(Theme.Colors.onAccent, Theme.Colors.accent).frame(width: 40, height: 44)
            }
            .accessibilityLabel("Stop and send")
            .disabled(status != nil)
            .opacity(status == nil ? 1 : 0.4)
        }
        .buttonStyle(.plain)
        .foregroundStyle(Theme.Colors.text)
        .padding(.bottom, Theme.Space.xs)
    }
}


/// The voice as it is spoken, as in the web app's recorder bar: one bar per moment, newest on the right, height in
/// proportion to loudness (no smoothing, so it stops when the voice stops), a dot for silence.
struct Waveform: View {
    let levels: [Double]

    var body: some View {
        GeometryReader { geo in
            let count = Dictation.waveformBars
            let step = geo.size.width / CGFloat(count)
            HStack(alignment: .center, spacing: 0) {
                ForEach(0..<count, id: \.self) { i in
                    let sample = i - (count - levels.count)
                    let level = sample >= 0 ? levels[sample] : 0
                    Capsule()
                        .fill(level > 0.04 ? Theme.Colors.accent : Theme.Colors.textSecondary.opacity(0.6))
                        .frame(width: 3, height: max(3, geo.size.height * CGFloat(level)))
                        .frame(width: step)
                }
            }
            .frame(height: geo.size.height)
        }
        .accessibilityHidden(true)
    }
}

/// A thin track with a filled part; tap or drag anywhere on it to move.
private struct Scrubber: View {
    let progress: Double
    let seek: (Double) -> Void

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                Capsule().fill(Theme.Colors.textSecondary.opacity(0.3)).frame(height: 3)
                Capsule().fill(Theme.Colors.accent).frame(width: max(3, geo.size.width * progress), height: 3)
            }
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onEnded { value in
                seek(Double(value.location.x / max(1, geo.size.width)))
            })
        }
        .accessibilityLabel("Position in the reply")
    }
}

private struct BareIcon: View {
    let symbol: String

    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: 20, weight: .regular))
            .foregroundStyle(Theme.Colors.text)
            .frame(width: 40, height: 44)
            .contentShape(Rectangle())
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

/// The round down-chevron button over the bottom of a transcript scrolled up from its newest rows, as on the web
/// (`.scroll-to-bottom`): 36 pt, the surface colour with a hairline border and a soft shadow, a badge with the
/// number of replies that came in meanwhile.
struct JumpToLatestButton: View {
    let unseen: Int
    let action: () -> Void
    @ScaledMetric(relativeTo: .body) private var size: CGFloat = 36

    var body: some View {
        Button(action: action) {
            Image(systemName: "chevron.down")
                .font(.system(size: size * 0.42, weight: .semibold))
                .foregroundStyle(Theme.Colors.textSecondary)
                .frame(width: size, height: size)
                .background(Theme.Colors.surface, in: Circle())
                .overlay(Circle().strokeBorder(Theme.Colors.separator))
                .shadow(color: Theme.Colors.shadow, radius: 7, y: 4)
                .overlay(alignment: .topTrailing) {
                    if unseen > 0 {
                        Text("\(min(unseen, 99))")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(Theme.Colors.onAccent)
                            .padding(.horizontal, 4)
                            .frame(minWidth: 16, minHeight: 16)
                            .background(Theme.Colors.accent, in: Capsule())
                            .offset(x: 4, y: -4)
                    }
                }
                .frame(width: max(44, size), height: max(44, size))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Scroll to latest")
        .accessibilityValue(unseen > 0 ? "\(unseen) new" : "")
    }
}

/// An approval request where the agent paused in the chat: the command, and while it is still waiting, the answer
/// buttons. Once answered (here, from the banner, the notification or another device) only the request remains.
private struct InlineApproval: View {
    let text: String
    let date: Date?
    let pending: Approval?
    let answer: (Approval.Answer) -> Void

    private var command: String? {
        let parts = text.components(separatedBy: "```")
        guard parts.count >= 3 else { return nil }
        let block = parts[1].trimmingCharacters(in: .whitespacesAndNewlines)
        return block.isEmpty ? nil : block
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            Label(pending == nil ? "Approval requested" : "Waiting for your approval", systemImage: "exclamationmark.shield")
                .font(Theme.Fonts.small.weight(.semibold))
                .foregroundStyle(pending == nil ? Theme.Colors.textSecondary : Color.orange)
            if let command {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(command).font(.system(.footnote, design: .monospaced)).textSelection(.enabled).padding(Theme.Space.sm)
                }
                .background(Theme.Colors.bg, in: RoundedRectangle(cornerRadius: 8))
            } else {
                Text(text).font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary).lineLimit(6)
            }
            if let pending {
                HStack(spacing: Theme.Space.sm) {
                    Button("Allow once") { answer(.once) }.buttonStyle(.borderedProminent)
                    Button("For this chat") { answer(.session) }.buttonStyle(.bordered)
                    Button("Deny", role: .destructive) { answer(.deny) }.buttonStyle(.bordered)
                    Spacer(minLength: 0)
                    if let expires = pending.expires {
                        Text(expires, style: .timer).font(Theme.Fonts.caption.monospacedDigit()).foregroundStyle(Theme.Colors.textSecondary)
                    }
                }
                .controlSize(.small)
            }
        }
        .padding(Theme.Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
        .overlay(alignment: .leading) {
            if pending != nil { RoundedRectangle(cornerRadius: 2).fill(Color.orange).frame(width: 3).padding(.vertical, Theme.Space.sm) }
        }
        .padding(.vertical, Theme.Space.xs)
        .tint(Theme.Colors.accent)
    }
}

/// A turn Parley itself sent the agent (the meeting hand-off): one quiet line saying what it was for; opening it
/// shows the full instruction. Not a bubble — the user did not write it.
private struct ParleyNote: View {
    let text: String
    var label: String? = nil
    @State private var open = false

    private var summary: String {
        if let label, !label.isEmpty { return label }
        return text.hasPrefix("📼 Recording ") ? "Transcript sent to the agent for summary" : "Parley sent the agent an instruction"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xs) {
            Button { withAnimation(.snappy) { open.toggle() } } label: {
                HStack(spacing: 4) {
                    Text(summary)
                    Image(systemName: "chevron.right").imageScale(.small).rotationEffect(.degrees(open ? 90 : 0))
                }
                .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
            }
            .buttonStyle(.plain)
            if open {
                Text(text).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).textSelection(.enabled)
                    .padding(.leading, Theme.Space.sm)
                    .overlay(alignment: .leading) { Rectangle().fill(Theme.Colors.textSecondary.opacity(0.4)).frame(width: 2) }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, Theme.Space.xs)
    }
}

private struct AgentReply: View {
    let text: String
    var quote: ((String) -> Void)? = nil

    var body: some View {
        ForEach(Array(ReplyPart.split(text).enumerated()), id: \.offset) { _, part in
            if part.locked {
                VStack(alignment: .leading, spacing: 4) {
                    Label("Only you", systemImage: "lock.fill").font(.caption.bold())
                    Text(verbatim: part.text).textSelection(.enabled)
                }
                .padding(Theme.Space.sm)
                .background(Theme.Colors.accentSoft, in: RoundedRectangle(cornerRadius: 10))
            } else if let quote {
                MessageText(markdown: part.text, onQuote: quote)
            } else {
                MarkdownWithTables(markdown: part.text).textSelection(.enabled)
            }
        }
    }
}
