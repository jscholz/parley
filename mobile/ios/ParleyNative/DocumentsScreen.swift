import SwiftUI
import WebKit

/// The document shelf: what the agent has shown, the same list as on the desktop. Closing one here closes it there.
struct DocumentsScreen: View {
    let store: DocShelfStore
    let api: ParleyAPI
    /// Open the chat a meeting belongs to.
    var openChat: (String, String) -> Void = { _, _ in }

    var body: some View {
        List {
            let open = store.shelf.open
            if !store.loaded {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            } else if open.isEmpty && store.shelf.closed.isEmpty {
                Section {
                    Text("Nothing open. Files the agent shows you and meeting transcripts appear here, on every device.")
                        .font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary)
                }
            }
            if !open.isEmpty {
                Section {
                    ForEach(open) { doc in
                        NavigationLink { DocumentReader(doc: doc, store: store, api: api) } label: { DocRow(doc: doc) }
                            .swipeActions { Button("Close") { Task { await store.close(doc, api: api) } }.tint(Theme.Colors.textSecondary) }
                    }
                } footer: { Text("Swipe to close a document on all your devices.") }
            }
            if !store.shelf.closed.isEmpty {
                Section("Recently closed") {
                    ForEach(store.shelf.closed) { doc in
                        Button { Task { await store.reopen(doc, api: api) } } label: {
                            HStack { DocRow(doc: doc); Spacer(); Image(systemName: "arrow.uturn.backward").foregroundStyle(Theme.Colors.textSecondary) }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            MeetingsLibrary(api: api, openChat: openChat)
        }
        .scrollContentBackground(.hidden)
        .background(Theme.Colors.bg)
        .navigationTitle("Documents")
        .navigationBarTitleDisplayMode(.inline)
        .task { await store.refresh(api: api) }
        .refreshable { await store.refresh(api: api) }
    }
}

private struct DocRow: View {
    let doc: ShelfDoc

    var body: some View {
        HStack(spacing: Theme.Space.md) {
            Image(systemName: doc.isMeeting ? "waveform" : doc.format == "html" ? "globe" : "doc.text").foregroundStyle(Theme.Colors.textSecondary).frame(width: 22)
            VStack(alignment: .leading, spacing: 2) {
                Text(doc.title).font(Theme.Fonts.body).lineLimit(2)
                HStack(spacing: 4) {
                    Text(doc.isMeeting ? "Meeting" : doc.format == "markdown" ? "Markdown" : doc.format == "html" ? "Web page" : "Text")
                    if let updated = doc.updated { Text("· " + ChatSection.shortAge(updated, now: Date())) }
                }
                .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
            }
        }
    }
}

/// One document, read from the store (which already holds it if it was shown while the app was open).
struct DocumentReader: View {
    let doc: ShelfDoc
    let store: DocShelfStore
    let api: ParleyAPI
    @State private var content: DocContent?
    @State private var loaded = false

    /// "Meeting · updated 2h ago" / "Markdown · updated 2h ago".
    private var meta: String {
        let kind = doc.isCall ? "Live call" : doc.captureId != nil ? "Meeting" : doc.format == "markdown" ? "Markdown" : doc.format == "html" ? "Web page" : "Text"
        guard let date = doc.updated else { return kind }
        return kind + " · updated " + date.formatted(.relative(presentation: .named))
    }

    var body: some View {
        Group {
            if let content {
                if content.format == "html" {
                    HTMLDocument(html: content.content, base: api.base)
                } else {
                    DocumentView(title: content.title, text: content.content, markdown: content.format == "markdown",
                                 meeting: doc.captureId.map { ($0, api, doc.durationMS.map { $0 / 1000 }) }, isCall: doc.isCall, meta: meta)
                }
            } else if loaded {
                if doc.captureId != nil {
                    ContentUnavailableView("Nothing transcribed yet", systemImage: "waveform",
                                           description: Text("The first lines appear about half a minute into a recording."))
                } else {
                    ContentUnavailableView("Couldn't open this document", systemImage: "doc.questionmark",
                                           description: Text("The server no longer has its text. Ask the agent to show it again."))
                }
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.Colors.bg)
        .documentChrome(title: content?.title ?? doc.title,
                        kind: doc.isCall ? .call : doc.captureId != nil ? .meeting : content?.format == "html" ? .webPage : .document,
                        shareText: content?.content,
                        openChat: (doc.artifactChatId ?? doc.chatId).map { chat in { DocOpener.shared.showInChat(chat, key: doc.artifactId, title: doc.title) } },
                        meeting: doc.isCall ? nil : doc.captureId.map { ($0, api) })
        // The store's copy changes when the agent shows the document again (a live transcript does, repeatedly).
        .task(id: store.contents[doc.id]) {
            if doc.isCall, let id = doc.captureId, let transcript = try? await api.captureTranscript(id) {
                content = DocContent(title: doc.title, content: transcript, format: "markdown")
            } else {
                content = await store.content(for: doc, api: api)
            }
            loaded = true
            // The meeting being recorded right now: its transcript grows, so read it again every few seconds.
            while let capture = doc.captureId, MeetingRecorder.shared.captureID == capture, !Task.isCancelled {
                try? await Task.sleep(for: .seconds(8))
                if let fresh = try? await api.captureTranscript(capture) { content = DocContent(title: doc.title, content: fresh, format: "markdown") }
            }
        }
    }
}

/// An HTML document, shown as a page with scripts off. Links open in the browser, not inside the document.
private struct HTMLDocument: UIViewRepresentable {
    let html: String
    let base: URL

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.isOpaque = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        guard context.coordinator.shown != html else { return }
        context.coordinator.shown = html
        // The server's address is the base, so the images the agent attached (`/api/parley/media/…`) load.
        view.loadHTMLString(html, baseURL: base)
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var shown: String?

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.navigationType == .linkActivated, let url = action.request.url else { return .allow }
            _ = await UIApplication.shared.open(url)
            return .cancel
        }
    }
}

/// Offered for a few seconds when the agent shows a document, wherever you are in the app.
struct FreshDocumentBar: View {
    let store: DocShelfStore
    let open: (ShelfDoc) -> Void

    var body: some View {
        if let doc = store.fresh {
            HStack(spacing: Theme.Space.sm) {
                Button { open(doc) } label: {
                    HStack(spacing: Theme.Space.sm) {
                        Image(systemName: "doc.text.fill").foregroundStyle(Theme.Colors.accent)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(doc.title).font(Theme.Fonts.small.weight(.semibold)).foregroundStyle(Theme.Colors.text).lineLimit(1)
                            Text("New document · tap to read").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                        }
                        Spacer(minLength: 0)
                    }
                }
                .buttonStyle(.plain)
                Button { store.dismissFresh() } label: { Image(systemName: "xmark").font(.footnote.weight(.semibold)).foregroundStyle(Theme.Colors.textSecondary).padding(6) }
            }
            .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.sm)
            .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
            .padding(.horizontal, Theme.Space.md).padding(.bottom, Theme.Space.xs)
            .task(id: doc.id) {
                try? await Task.sleep(for: .seconds(12))
                if store.fresh?.id == doc.id { store.dismissFresh() }
            }
        }
    }
}

/// Asks the app to open a document in the viewer, from wherever a card for it is tapped.
@MainActor @Observable
final class DocOpener {
    static let shared = DocOpener()
    private(set) var request: ShelfDoc?
    /// "Show in chat": the chat to open and the card in it to land on.
    private(set) var jump: Jump?
    struct Jump: Equatable { let chat: String; let key: String?; let title: String }
    func open(_ doc: ShelfDoc) { request = doc }
    func showInChat(_ chat: String, key: String?, title: String) { jump = Jump(chat: chat, key: key, title: title) }
    func taken() { request = nil; jump = nil }
}

/// The card in a chat where a document or a meeting came up. Tapping opens it in the viewer.
struct ArtifactCard: View {
    let artifact: MessageRow.Artifact
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: Theme.Space.md) {
                Image(systemName: artifact.isCall ? "phone.fill" : artifact.isMeeting ? "waveform" : artifact.format == "html" ? "globe" : "doc.text")
                    .font(.title3).foregroundStyle(artifact.live ? Theme.Colors.danger : Theme.Colors.accent)
                    .frame(width: 40, height: 40).background(Theme.Colors.bg, in: RoundedRectangle(cornerRadius: 10))
                VStack(alignment: .leading, spacing: 2) {
                    Text(artifact.title).font(Theme.Fonts.small.weight(.semibold)).foregroundStyle(Theme.Colors.text).lineLimit(2).multilineTextAlignment(.leading)
                    Text(subtitle).font(Theme.Fonts.caption).foregroundStyle(artifact.live ? Theme.Colors.danger : Theme.Colors.textSecondary)
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.Colors.textSecondary)
            }
            .padding(Theme.Space.md)
            .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
        }
        .buttonStyle(.plain)
        .frame(maxWidth: 420, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, Theme.Space.xs)
    }

    private var subtitle: String {
        if artifact.isCall { return artifact.callSubtitle }
        if artifact.isMeeting { return artifact.live ? "Meeting · recording…" : "Meeting transcript" }
        return artifact.format == "markdown" ? "Document" : artifact.format == "html" ? "Web page" : "Text"
    }
}
