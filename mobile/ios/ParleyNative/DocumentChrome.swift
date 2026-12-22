import SwiftUI

/// The document header, the same on the phone and on the web (2026-12-16 unification spec, /tmp/ux-audit/SPEC.md):
/// kind glyph + title; then **Chat** (back to where the document came up in its chat), then **⋯** (Share; for
/// meetings Rename and Delete meeting). The meta line and the meeting player sit under it, in `DocumentView`.
struct DocumentChrome: ViewModifier {
    enum Kind { case document, meeting, webPage
        var symbol: String { switch self { case .document: "doc.text"; case .meeting: "waveform"; case .webPage: "globe" } }
    }

    let title: String
    let kind: Kind
    let shareText: String?
    let openChat: (() -> Void)?
    /// A meeting's capture id and the API, for Rename and Delete meeting.
    var meeting: (capture: String, api: ParleyAPI)? = nil

    @Environment(\.dismiss) private var dismiss
    @State private var download: RecordingDownload?
    @State private var downloading = false
    @State private var shownTitle: String?
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var confirmDelete = false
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
                            Button(downloading ? "Downloading…" : "Download recording", systemImage: "arrow.down.circle") { fetchRecording() }
                                .disabled(downloading || MeetingRecorder.shared.captureID == meeting?.capture)
                            Button("Delete meeting…", systemImage: "trash", role: .destructive) { confirmDelete = true }
                                .disabled(MeetingRecorder.shared.captureID == meeting?.capture)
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
            .confirmationDialog("Delete this meeting?", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("Delete meeting", role: .destructive) { deleteMeeting() }
            } message: { Text("The recording and transcript move to Recently Deleted. You can restore the meeting there. If the chat has no user messages or other meetings, it will also be deleted.") }
            .sheet(item: $download) { file in
                RecordingExport(url: file.id).onDisappear { try? FileManager.default.removeItem(at: file.id) }
            }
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

    private func deleteMeeting() {
        guard let meeting else { return }
        Task {
            if await meeting.api.captureDiscard(meeting.capture, reason: "user_discard_document") {
                if MeetingAudio.shared.captureID == meeting.capture { MeetingAudio.shared.stop() }
                NotificationCenter.default.post(name: .meetingDeleted, object: meeting.capture)
                dismiss()
            } else { notice = "Couldn’t delete the meeting." }
        }
    }

    private func fetchRecording() {
        guard let meeting else { return }
        downloading = true
        Task {
            defer { downloading = false }
            do {
                let url = meeting.api.endpoint("captures/\(meeting.capture)/audio", query: [])
                let (temp, response) = try await meeting.api.session.download(from: url)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
                let file = FileManager.default.temporaryDirectory.appendingPathComponent("Meeting-\(UUID()).m4a")
                try FileManager.default.moveItem(at: temp, to: file)
                download = RecordingDownload(id: file)
            } catch { notice = "Couldn’t download the recording." }
        }
    }
}

extension Notification.Name {
    static let meetingDeleted = Notification.Name("ParleyMeetingDeleted")
}

private struct RecordingDownload: Identifiable { let id: URL }

private struct RecordingExport: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIDocumentPickerViewController {
        UIDocumentPickerViewController(forExporting: [url], asCopy: true)
    }
    func updateUIViewController(_ controller: UIDocumentPickerViewController, context: Context) {}
}

extension View {
    func documentChrome(title: String, kind: DocumentChrome.Kind, shareText: String?, openChat: (() -> Void)?,
                        meeting: (capture: String, api: ParleyAPI)? = nil) -> some View {
        modifier(DocumentChrome(title: title, kind: kind, shareText: shareText, openChat: openChat, meeting: meeting))
    }
}
