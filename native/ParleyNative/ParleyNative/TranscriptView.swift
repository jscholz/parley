import MarkdownUI
import SwiftUI

struct TranscriptView: View {
    let api: ParleyAPI
    let chat: ChatSummary
    let hub: LiveHub
    @State private var store: TranscriptStore
    @Environment(\.scenePhase) private var scenePhase

    init(api: ParleyAPI, chat: ChatSummary, hub: LiveHub) {
        self.api = api
        self.chat = chat
        self.hub = hub
        _store = State(initialValue: TranscriptStore(chatID: chat.chatID))
    }

    var body: some View {
        TranscriptList(items: store.items, hasMore: store.hasMore) {
            Task { await store.loadOlder(api: api) }
        }
        // Under the navigation bar at the top; at the bottom it ends where the composer (and keyboard) begins.
        .ignoresSafeArea(.container, edges: .top)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ComposerBar(error: store.sendError) { text in await store.send(text, api: api) }
        }
        .navigationTitle(chat.displayTitle)
        .navigationBarTitleDisplayMode(.inline)
        .overlay {
            if store.items.isEmpty {
                if let error = store.error {
                    ContentUnavailableView("Couldn't load this chat", systemImage: "exclamationmark.triangle", description: Text(error))
                } else if store.loadedOnce {
                    ContentUnavailableView("Nothing here yet", systemImage: "bubble.left")
                } else {
                    ProgressView()
                }
            }
        }
        .task {
            hub.listen(chat: chat.chatID) { [store, api] event in store.receive(event, api: api) }
            await store.refresh(api: api)
        }
        .onDisappear { hub.stopListening(chat: chat.chatID) }
        .onChange(of: scenePhase) { _, phase in
            // Back from the background: whatever happened meanwhile is in the saved rows.
            if phase == .active { Task { await store.refresh(api: api) } }
        }
    }
}

struct TranscriptItemView: View {
    let item: TranscriptItem

    var body: some View {
        switch item {
        case .user(_, let text, _):
            HStack {
                Spacer(minLength: 48)
                Text(text)
                    .textSelection(.enabled)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(Color.accentColor.opacity(0.18), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
        case .assistant(_, let text):
            Markdown(text)
                .markdownTheme(.parley)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
        case .tools(_, let names):
            ToolRunView(names: names)
        case .working:
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Working…").font(.footnote).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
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
            .font(.footnote)
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension MarkdownUI.Theme {
    /// System text sizes and colours; code blocks scroll sideways instead of wrapping.
    static let parley = Theme.basic
        .code {
            FontFamilyVariant(.monospaced)
            FontSize(.em(0.88))
            BackgroundColor(Color(.secondarySystemBackground))
        }
        .codeBlock { configuration in
            ScrollView(.horizontal, showsIndicators: false) {
                configuration.label
                    .markdownTextStyle {
                        FontFamilyVariant(.monospaced)
                        FontSize(.em(0.85))
                    }
                    .padding(12)
            }
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .markdownMargin(top: 8, bottom: 8)
        }
}

/// Text field and send button. Sits in the bottom safe area, so the system moves it with the keyboard and the
/// transcript's bottom inset follows.
private struct ComposerBar: View {
    let error: String?
    let send: (String) async -> Bool
    @State private var text = ""
    @FocusState private var focused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let error {
                Text("Not sent: \(error)").font(.footnote).foregroundStyle(.red).padding(.horizontal, 6)
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Message", text: $text, axis: .vertical)
                    .lineLimit(1...6)
                    .focused($focused)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                Button {
                    let outgoing = trimmed
                    text = ""
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    Task {
                        if await !send(outgoing), text.isEmpty { text = outgoing }
                    }
                } label: {
                    Image(systemName: "arrow.up.circle.fill").font(.system(size: 32))
                }
                .disabled(trimmed.isEmpty)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.bar)
    }
}
