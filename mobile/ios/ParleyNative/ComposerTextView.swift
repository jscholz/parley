import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The composer's text box: a native text view (as Claude, WhatsApp and Messages use), so that long-press → Paste
/// works for images and files, not just text. Pasted images, PDFs and other files become attachments through
/// `onPasteFiles`; pasted text goes into the box as usual. Grows with its text up to `maxLines`, then scrolls.
///
/// Scrolling is always on and the height is measured from the text on every change (typing, dictation, a restored
/// draft, a width change) and set as a fixed frame. 2026-12-15 device bug: with scrolling switched on only when
/// SwiftUI happened to re-measure, a long dictation was capped at 8 lines with scrolling still off — clipped,
/// unscrollable, and jumping as it was edited.
struct ComposerTextView: View {
    @Binding var text: String
    @Binding var focused: Bool
    let placeholder: String
    var maxLines = 8
    let onPasteFiles: ([OutgoingAttachment]) -> Void
    @State private var height = ComposerTextBox.restingHeight

    init(text: Binding<String>, focused: Binding<Bool>, placeholder: String, maxLines: Int = 8,
         onPasteFiles: @escaping ([OutgoingAttachment]) -> Void) {
        _text = text
        _focused = focused
        self.placeholder = placeholder
        self.maxLines = maxLines
        self.onPasteFiles = onPasteFiles
    }

    var body: some View {
        ComposerTextBox(text: $text, focused: $focused, height: $height, placeholder: placeholder, maxLines: maxLines,
                        onPasteFiles: onPasteFiles)
            .frame(height: height)
    }
}

struct ComposerTextBox: UIViewRepresentable {
    static let inset: CGFloat = 13
    static var restingHeight: CGFloat { ceil(UIFont.preferredFont(forTextStyle: .body).lineHeight) + inset * 2 }

    @Binding var text: String
    @Binding var focused: Bool
    @Binding var height: CGFloat
    let placeholder: String
    var maxLines = 8
    let onPasteFiles: ([OutgoingAttachment]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    /// Fit the box to its text, up to `maxLines`; beyond that it keeps the cap and the text scrolls inside it.
    func measure(_ view: PastingTextView) {
        let width = view.bounds.width
        guard width > 0 else { return }
        let fitting = ceil(view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude)).height)
        let cap = ceil((view.font?.lineHeight ?? 22) * CGFloat(maxLines)) + view.textContainerInset.top + view.textContainerInset.bottom
        let wanted = max(Self.restingHeight, min(fitting, cap))
        if abs(wanted - height) > 0.5 { DispatchQueue.main.async { height = wanted } }
    }

    func makeUIView(context: Context) -> PastingTextView {
        let view = PastingTextView()
        view.delegate = context.coordinator
        view.font = .preferredFont(forTextStyle: .body)
        view.adjustsFontForContentSizeCategory = true
        view.textColor = UIColor(Theme.Colors.text)
        view.tintColor = UIColor(Theme.Colors.accent)
        view.backgroundColor = .clear
        view.textContainerInset = UIEdgeInsets(top: Self.inset, left: 0, bottom: Self.inset, right: 0)
        view.textContainer.lineFragmentPadding = 4
        view.isScrollEnabled = true
        view.alwaysBounceVertical = false
        view.keyboardDismissMode = .interactive
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.onPasteFiles = { files in context.coordinator.parent.onPasteFiles(files) }
        view.onWidthChange = { [weak view] in if let view { context.coordinator.parent.measure(view) } }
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
            measure(view)
            DispatchQueue.main.async {
                view.scrollRangeToVisible(view.selectedRange)
                if view.contentSize.height > view.bounds.height + 1 { view.flashScrollIndicators() }
            }
        }
        if focused, !view.isFirstResponder, view.window != nil {
            DispatchQueue.main.async { view.becomeFirstResponder() }
        } else if !focused, view.isFirstResponder {
            DispatchQueue.main.async { view.resignFirstResponder() }
        }
    }

    @MainActor
    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: ComposerTextBox
        init(_ parent: ComposerTextBox) { self.parent = parent }

        func textViewDidChange(_ view: UITextView) {
            guard let view = view as? PastingTextView else { return }
            view.updatePlaceholder()
            if parent.text != view.text { parent.text = view.text }
            parent.measure(view)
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
    var onWidthChange: (() -> Void)?
    let placeholder = UILabel()
    private var lastWidth: CGFloat = 0
    private var lastHeight: CGFloat = 0

    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.width != lastWidth {
            lastWidth = bounds.width
            DispatchQueue.main.async { [weak self] in self?.onWidthChange?() }
        }
        // The box just grew or shrank around the caret: keep the caret in sight.
        if bounds.height != lastHeight {
            lastHeight = bounds.height
            if isFirstResponder { DispatchQueue.main.async { [weak self] in guard let self else { return }; self.scrollRangeToVisible(self.selectedRange) } }
        }
    }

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
