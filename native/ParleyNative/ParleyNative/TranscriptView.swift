import MarkdownUI
import SwiftUI

/// One chat: transcript above, composer below. A chat that has never been sent to shows a greeting instead.
struct ChatScreen: View {
    let api: ParleyAPI
    let hub: LiveHub
    let chatID: String
    let isNew: Bool
    let agentLabel: String
    let onFirstSend: (String) -> Void
    @State private var store: TranscriptStore
    @Environment(\.scenePhase) private var scenePhase

    init(api: ParleyAPI, hub: LiveHub, chatID: String, isNew: Bool, agentLabel: String, onFirstSend: @escaping (String) -> Void) {
        self.api = api
        self.hub = hub
        self.chatID = chatID
        self.isNew = isNew
        self.agentLabel = agentLabel
        self.onFirstSend = onFirstSend
        _store = State(initialValue: TranscriptStore(chatID: chatID))
    }

    var body: some View {
        ZStack {
            Theme.Colors.bg.ignoresSafeArea()
            if store.items.isEmpty {
                if isNew {
                    Greeting(agentLabel: agentLabel)
                } else if let error = store.error {
                    ContentUnavailableView("Couldn't load this chat", systemImage: "exclamationmark.triangle", description: Text(error))
                } else if !store.loadedOnce {
                    ProgressView()
                }
            } else {
                TranscriptList(items: store.items, hasMore: store.hasMore) {
                    Task { await store.loadOlder(api: api) }
                }
                // Under the navigation bar at the top; at the bottom it ends where the composer (and keyboard) begins.
                .ignoresSafeArea(.container, edges: .top)
            }
        }
        .tint(Theme.Colors.accent)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            ComposerBar(placeholder: "Message \(agentLabel)", error: store.sendError) { text in
                if isNew && store.items.isEmpty { onFirstSend(text) }
                return await store.send(text, api: api)
            }
        }
        .task {
            hub.listen(chat: chatID) { [store, api] event in store.receive(event, api: api) }
            if !isNew { await store.refresh(api: api) }
        }
        .onDisappear { hub.stopListening(chat: chatID) }
        .onChange(of: scenePhase) { _, phase in
            // Back from the background: whatever happened meanwhile is in the saved rows.
            if phase == .active, !store.items.isEmpty { Task { await store.refresh(api: api) } }
        }
    }
}

private struct Greeting: View {
    let agentLabel: String

    var body: some View {
        VStack(spacing: Theme.Space.lg) {
            Image(systemName: "sparkle").font(.system(size: 34)).foregroundStyle(Theme.Colors.accent)
            Text("What's on your mind?")
                .font(.system(.title, design: .serif))
                .foregroundStyle(Theme.Colors.text)
        }
        .padding(.bottom, 60)
    }
}

struct TranscriptItemView: View {
    let item: TranscriptItem

    var body: some View {
        switch item {
        case .user(_, let text, _):
            HStack {
                Spacer(minLength: 56)
                Text(text)
                    .font(Theme.Fonts.body)
                    .foregroundStyle(Theme.Colors.text)
                    .textSelection(.enabled)
                    .padding(.horizontal, Theme.Space.lg)
                    .padding(.vertical, 10)
                    .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: Theme.Radius.bubble, style: .continuous))
            }
        case .assistant(_, let text):
            VStack(alignment: .leading, spacing: Theme.Space.sm) {
                Markdown(text)
                    .markdownTheme(.parley)
                    .textSelection(.enabled)
                MessageActions(text: text)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        case .tools(_, let names):
            ToolRunView(names: names)
        case .working:
            HStack(spacing: Theme.Space.sm) {
                ProgressView().controlSize(.small)
                Text("Working…").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// The small icons under a reply.
private struct MessageActions: View {
    let text: String
    @State private var copied = false

    var body: some View {
        HStack(spacing: Theme.Space.lg) {
            Button {
                UIPasteboard.general.string = text
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
                copied = true
                Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
            }
            .accessibilityLabel("Copy")
        }
        .font(.system(size: 15))
        .foregroundStyle(Theme.Colors.textSecondary)
        .buttonStyle(.plain)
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

/// A slim pill that grows with the text. The send button appears, in the accent colour, once there is something to send.
private struct ComposerBar: View {
    let placeholder: String
    let error: String?
    let send: (String) async -> Bool
    @State private var text = UserDefaults.standard.string(forKey: "draft") ?? ""
    @FocusState private var focused: Bool

    private var trimmed: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.xs) {
            if let error {
                Text("Not sent: \(error)").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger).padding(.horizontal, Theme.Space.md)
            }
            HStack(alignment: .bottom, spacing: Theme.Space.sm) {
                TextField(placeholder, text: $text, axis: .vertical)
                    .font(Theme.Fonts.body)
                    .lineLimit(1...8)
                    .focused($focused)
                    .padding(.leading, Theme.Space.lg)
                    .padding(.vertical, 13)
                if !trimmed.isEmpty {
                    Button {
                        let outgoing = trimmed
                        text = ""
                        UIImpactFeedbackGenerator(style: .light).impactOccurred()
                        Task {
                            if await !send(outgoing), text.isEmpty { text = outgoing }
                        }
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(Theme.Colors.onAccent)
                            .frame(width: 34, height: 34)
                            .background(Theme.Colors.accent, in: Circle())
                    }
                    .padding(.trailing, 7)
                    .padding(.bottom, 7)
                    .transition(.scale.combined(with: .opacity))
                } else {
                    Color.clear.frame(width: Theme.Space.lg, height: 1)
                }
            }
            .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
            .animation(.snappy(duration: 0.18), value: trimmed.isEmpty)
        }
        .padding(.horizontal, Theme.Space.md)
        .padding(.top, Theme.Space.sm)
        .padding(.bottom, Theme.Space.sm)
        .background(Theme.Colors.bg)
    }
}
