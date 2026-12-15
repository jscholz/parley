import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The composer's text box: a native text view (as Claude, WhatsApp and Messages use), so that long-press → Paste
/// works for images and files, not just text. Pasted images, PDFs and other files become attachments through
/// `onPasteFiles`; pasted text goes into the box as usual. Grows with its text up to `maxLines`, then scrolls.
///
/// Typing does no extra work per keystroke: the text view reports its text to the binding, as SwiftUI's own text
/// field did, and the height is measured only when SwiftUI asks for it.
struct ComposerTextView: UIViewRepresentable {
    @Binding var text: String
    @Binding var focused: Bool
    let placeholder: String
    var maxLines = 8
    let onPasteFiles: ([OutgoingAttachment]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> PastingTextView {
        let view = PastingTextView()
        view.delegate = context.coordinator
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(Theme.Colors.text)
        view.tintColor = UIColor(Theme.Colors.accent)
        view.backgroundColor = .clear
        view.textContainerInset = UIEdgeInsets(top: 13, left: 0, bottom: 13, right: 0)
        view.textContainer.lineFragmentPadding = 4
        view.isScrollEnabled = false
        view.keyboardDismissMode = .interactive
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.onPasteFiles = { files in context.coordinator.parent.onPasteFiles(files) }
        view.placeholder.text = placeholder
        view.text = text
        view.updatePlaceholder()
        return view
    }

    func updateUIView(_ view: PastingTextView, context: Context) {
        context.coordinator.parent = self
        view.placeholder.text = placeholder
        if view.text != text {
            // Set from outside (restore, dictation, a call's leftover words, a cleared draft): caret to the end.
            view.text = text
            let end = view.endOfDocument
            view.selectedTextRange = view.textRange(from: end, to: end)
            view.updatePlaceholder()
        }
        if focused, !view.isFirstResponder, view.window != nil {
            DispatchQueue.main.async { view.becomeFirstResponder() }
        } else if !focused, view.isFirstResponder {
            DispatchQueue.main.async { view.resignFirstResponder() }
        }
    }

    /// One line at rest, growing with the text to `maxLines`, then a fixed height that scrolls.
    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: PastingTextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width > 0 else { return nil }
        let fitting = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height
        let line = view.font?.lineHeight ?? 22
        let cap = line * CGFloat(maxLines) + view.textContainerInset.top + view.textContainerInset.bottom
        let scrolls = fitting > cap
        if view.isScrollEnabled != scrolls { DispatchQueue.main.async { view.isScrollEnabled = scrolls } }
        return CGSize(width: width, height: min(fitting, cap))
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ComposerTextView
        init(_ parent: ComposerTextView) { self.parent = parent }

        func textViewDidChange(_ view: UITextView) {
            (view as? PastingTextView)?.updatePlaceholder()
            if parent.text != view.text { parent.text = view.text }
        }

        func textViewDidBeginEditing(_ view: UITextView) {
            StallWatch.shared.mark("composer focused, keyboard coming up")
            if !parent.focused { parent.focused = true }
        }

        func textViewDidEndEditing(_ view: UITextView) {
            if parent.focused { parent.focused = false }
        }
    }
}

/// A text view that also accepts images and files on paste.
final class PastingTextView: UITextView {
    var onPasteFiles: (([OutgoingAttachment]) -> Void)?
    let placeholder = UILabel()

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        super.init(frame: frame, textContainer: textContainer)
        placeholder.font = .preferredFont(forTextStyle: .body)
        placeholder.adjustsFontForContentSizeCategory = true
        placeholder.textColor = UIColor(Theme.Colors.textSecondary)
        placeholder.translatesAutoresizingMaskIntoConstraints = false
        addSubview(placeholder)
        NSLayoutConstraint.activate([
            placeholder.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 4),
            placeholder.topAnchor.constraint(equalTo: topAnchor, constant: 13),
        ])
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func updatePlaceholder() { placeholder.isHidden = !text.isEmpty }

    /// Whether the clipboard holds something to attach. Uses the type-checking API, which does not read the
    /// clipboard (and so does not ask the user for permission).
    private var clipboardHasFiles: Bool {
        let board = UIPasteboard.general
        return board.hasImages || board.contains(pasteboardTypes: [UTType.pdf.identifier, UTType.movie.identifier, UTType.audio.identifier, UTType.fileURL.identifier])
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)), clipboardHasFiles { return true }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        let board = UIPasteboard.general
        // Text wins when there is text and nothing to attach (a copied paragraph that also carries a rich preview).
        guard clipboardHasFiles else { return super.paste(sender) }
        let providers = board.itemProviders
        Task { @MainActor in
            let files = await AttachmentPrep.pasted(providers)
            if files.isEmpty { super.paste(sender) } else { onPasteFiles?(files) }
        }
    }
}
