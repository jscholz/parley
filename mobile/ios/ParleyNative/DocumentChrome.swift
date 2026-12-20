import SwiftUI

/// The document header, the same on the phone and on the web (2026-12-16 unification spec, /tmp/ux-audit/SPEC.md):
/// kind glyph + title; then **Chat** (back to where the document came up in its chat), then **⋯** (Share; for
/// meetings Rename and Delete audio). The meta line and the meeting player sit under it, in `DocumentView`.
struct DocumentChrome: ViewModifier {
    enum Kind { case document, meeting, webPage, call
        var symbol: String { switch self { case .call: "phone.fill"; case .document: "doc.text"; case .meeting: "waveform"; case .webPage: "globe" } }
    }

    let title: String
    let kind: Kind
    let shareText: String?
    let openChat: (() -> Void)?
    /// A meeting's capture id and the API, for Rename and Delete audio.
    var meeting: (capture: String, api: ParleyAPI)? = nil

    @State private var shownTitle: String?
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var confirmPurge = false
    @State private var notice: String?

    func body(content: Content) -> some View {
        content
            .navigationTitle(shownTitle ?? title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .principal) {
                    Label(shownTitle ?? title, systemImage: kind.symbol).labelStyle(.titleAndIcon)
                        .font(.headline).lineLimit(1).truncationMode(.tail)
                }
                if let openChat {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(action: openChat) { Label("Chat", systemImage: "bubble.left").labelStyle(.titleAndIcon) }
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        if let shareText { ShareLink(item: shareText) { Label("Share", systemImage: "square.and.arrow.up") } }
                        if meeting != nil {
                            Button("Rename…", systemImage: "pencil") { newTitle = shownTitle ?? title; renaming = true }
                            Button("Delete audio…", systemImage: "trash", role: .destructive) { confirmPurge = true }
                        }
                    } label: { Image(systemName: "ellipsis").frame(width: 32, height: 32) }
                    .accessibilityLabel("More")
                }
            }
            .alert("Rename meeting", isPresented: $renaming) {
                TextField("Title", text: $newTitle)
                Button("Rename") { rename() }
                Button("Cancel", role: .cancel) {}
            } message: { Text("The meeting's chat is renamed too.") }
            .confirmationDialog("Delete this meeting's audio?", isPresented: $confirmPurge, titleVisibility: .visible) {
                Button("Delete audio", role: .destructive) { purge() }
            } message: { Text("The transcript stays. Playback and re-identifying speakers stop working. This can't be undone.") }
            .overlay(alignment: .bottom) {
                if let notice {
                    Text(notice).font(Theme.Fonts.small).padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.sm)
                        .background(Theme.Colors.surfaceRaised, in: Capsule()).padding(.bottom, Theme.Space.xl)
                        .task { try? await Task.sleep(for: .seconds(3)); self.notice = nil }
                }
            }
    }

    private func rename() {
        let title = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let meeting, !title.isEmpty else { return }
        Task {
            do { try await meeting.api.renameCapture(meeting.capture, title: title); shownTitle = title } catch { notice = "Couldn't rename it." }
        }
    }

    private func purge() {
        guard let meeting else { return }
        Task {
            MeetingAudio.shared.stop()
            do { try await meeting.api.purgeCaptureAudio(meeting.capture); notice = "Audio deleted. The transcript stays." } catch { notice = "Couldn't delete the audio." }
        }
    }
}

extension View {
    func documentChrome(title: String, kind: DocumentChrome.Kind, shareText: String?, openChat: (() -> Void)?,
                        meeting: (capture: String, api: ParleyAPI)? = nil) -> some View {
        modifier(DocumentChrome(title: title, kind: kind, shareText: shareText, openChat: openChat, meeting: meeting))
    }
}
