import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// Getting files into the composer: photo library, Files, camera.
enum AttachmentPrep {
    /// Photos over 1 MB (or in a format the agent may not read, like HEIC) are re-encoded as JPEG, at most 2048 px
    /// on the long side: the same rule as the web client.
    static func image(_ data: Data, name: String?) -> OutgoingAttachment? {
        guard let image = UIImage(data: data) else { return nil }
        let isPlain = data.starts(with: [0xFF, 0xD8]) || data.starts(with: [0x89, 0x50, 0x4E, 0x47])
        if isPlain, data.count <= 1_000_000 {
            let png = data.starts(with: [0x89, 0x50])
            return OutgoingAttachment(data: data, mimeType: png ? "image/png" : "image/jpeg", fileName: name ?? (png ? "image.png" : "photo.jpg"))
        }
        let longSide = max(image.size.width, image.size.height) * image.scale
        let scale = min(1, 2048 / max(longSide, 1))
        let size = CGSize(width: image.size.width * image.scale * scale, height: image.size.height * image.scale * scale)
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        let resized = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        guard let jpeg = resized.jpegData(compressionQuality: 0.85) else { return nil }
        let base = (name as NSString?)?.deletingPathExtension ?? "photo"
        return OutgoingAttachment(data: jpeg, mimeType: "image/jpeg", fileName: base + ".jpg")
    }

    /// What was pasted that can be attached: images, PDFs and other files (text goes into the text box instead).
    /// Each item gives its best representation.
    static func pasted(_ providers: [NSItemProvider]) async -> [OutgoingAttachment] {
        var out: [OutgoingAttachment] = []
        for provider in providers {
            if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier),
               let data = await load(provider, UTType.image), let image = image(data, name: provider.suggestedName) {
                out.append(image)
                continue
            }
            if let type = provider.registeredContentTypes.first(where: { !$0.conforms(to: .text) }), let data = await load(provider, type) {
                let ext = type.preferredFilenameExtension.map { "." + $0 } ?? ""
                let base = provider.suggestedName ?? "pasted"
                out.append(OutgoingAttachment(data: data, mimeType: type.preferredMIMEType ?? "application/octet-stream",
                                              fileName: base.contains(".") ? base : base + ext))
            }
        }
        return out
    }

    private static func load(_ provider: NSItemProvider, _ type: UTType) async -> Data? {
        await withCheckedContinuation { done in
            _ = provider.loadDataRepresentation(for: type) { data, _ in done.resume(returning: data) }
        }
    }

    static func file(at url: URL) -> OutgoingAttachment? {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: url) else { return nil }
        let type = UTType(filenameExtension: url.pathExtension)
        if type?.conforms(to: .image) == true, let image = image(data, name: url.lastPathComponent) { return image }
        return OutgoingAttachment(data: data, mimeType: type?.preferredMIMEType ?? "application/octet-stream", fileName: url.lastPathComponent)
    }
}

struct CameraPicker: UIViewControllerRepresentable {
    let onImage: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let parent: CameraPicker
        init(_ parent: CameraPicker) { self.parent = parent }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { parent.onImage(image) }
            parent.dismiss()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { parent.dismiss() }
    }
}

/// The files waiting in the composer.
struct AttachmentChips: View {
    let files: [OutgoingAttachment]
    let remove: (OutgoingAttachment) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Theme.Space.sm) {
                ForEach(files) { file in
                    ZStack(alignment: .topTrailing) {
                        Group {
                            if file.kind == "image", let image = UIImage(data: file.data) {
                                Image(uiImage: image).resizable().scaledToFill()
                            } else {
                                VStack(spacing: 4) {
                                    Image(systemName: "doc")
                                    Text(file.fileName).font(.caption2).lineLimit(2).multilineTextAlignment(.center)
                                }
                                .padding(6)
                                .foregroundStyle(Theme.Colors.textSecondary)
                            }
                        }
                        .frame(width: 64, height: 64)
                        .background(Theme.Colors.surfaceRaised)
                        .clipShape(RoundedRectangle(cornerRadius: Theme.Radius.control, style: .continuous))
                        Button { remove(file) } label: {
                            Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette)
                                .foregroundStyle(.white, .black.opacity(0.6)).font(.system(size: 18))
                        }
                        .offset(x: 6, y: -6)
                        .accessibilityLabel("Remove \(file.fileName)")
                    }
                }
            }
            .padding(.top, 8)
            .padding(.horizontal, 8)
        }
    }
}

/// What a message's footer can do. Handed to each row explicitly, because rows live inside UIKit cells.
@MainActor @Observable
final class TranscriptActions {
    let api: ParleyAPI
    let store: TranscriptStore
    let markUnreadFrom: (Date?) -> Void
    var showCall: (CallPlayback) -> Void = { _ in }
    /// Show what a run of tool steps did.
    var showTools: ([ToolStep]) -> Void = { _ in }
    /// Ask to rewind the chat to this (user) message.
    var rewind: (Message) -> Void = { _ in }
    /// Fork the chat from this message.
    var fork: (Message) -> Void = { _ in }
    /// Put a message into the composer as a quote, to reply to it.
    var quote: (Message) -> Void = { _ in }
    /// Quote a passage selected in a message, into the composer at its caret.
    var quoteText: (String) -> Void = { _ in }
    /// The agent's name, for lines that mention it.
    var agentLabel = "the agent"
    /// The approval with this id if it is still waiting for an answer.
    var pendingApproval: (String) -> Approval? = { _ in nil }
    var answerApproval: (Approval, Approval.Answer) -> Void = { _, _ in }
    /// Show a photo full screen.
    var showImage: (URL, String?) -> Void = { _, _ in }
    /// Read a reply aloud, or stop reading it.
    var togglePlay: (Message) -> Void = { _ in }
    var audio: AudioServices?

    init(api: ParleyAPI, store: TranscriptStore, markUnreadFrom: @escaping (Date?) -> Void) {
        self.api = api
        self.store = store
        self.markUnreadFrom = markUnreadFrom
    }

    func isPinned(_ message: Message) -> Bool { message.key.map { store.pinnedMessages.contains($0) } ?? false }

    func togglePin(_ message: Message, role: String) {
        Haptics.tap()
        Task { await store.togglePin(message, role: role, api: api) }
    }
}
