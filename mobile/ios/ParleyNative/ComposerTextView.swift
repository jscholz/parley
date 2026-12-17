import SwiftUI
import UIKit
import UniformTypeIdentifiers

/// The composer's text box: a native text view (as Claude, WhatsApp and Messages use), so that long-press → Paste
/// works for images and files, not just text. Pasted images, PDFs and other files become attachments through
/// `onPasteFiles`; pasted text goes into the box as usual. Grows with its text up to `maxLines`, then scrolls.
///
/// Lines starting with ">" are quotes and look like it inside the box: muted text after a bar, the ">" marker
/// hidden (it keeps its width, so the caret and wrapping stay where the text is). The text itself stays plain
/// markdown. A quote from a message (`insertion`) is written in at the caret, so quotes and replies interleave.
///
/// Scrolling is always on and the height is measured from the text on every change (typing, dictation, a restored
/// draft, a width change) and set as a fixed frame. 2026-12-15 device bug: with scrolling switched on only when
/// SwiftUI happened to re-measure, a long dictation was capped at 8 lines with scrolling still off — clipped,
/// unscrollable, and jumping as it was edited.
/// Where the composer's caret is, kept outside SwiftUI state so moving it redraws nothing. `place` asks the text
/// view to put the caret there the next time its text is set from outside (dictation landing mid-text).
final class ComposerCaret {
    var location: Int?
    var place: Int?
}

struct ComposerTextView: View {
    @Binding var text: String
    @Binding var focused: Bool
    @Binding var insertion: String?
    let placeholder: String
    var maxLines = 8
    var caret: ComposerCaret?
    let onPasteFiles: ([OutgoingAttachment]) -> Void
    @State private var height = ComposerTextBox.restingHeight

    init(text: Binding<String>, focused: Binding<Bool>, insertion: Binding<String?> = .constant(nil), caret: ComposerCaret? = nil,
         placeholder: String, maxLines: Int = 8, onPasteFiles: @escaping ([OutgoingAttachment]) -> Void) {
        _text = text
        _focused = focused
        _insertion = insertion
        self.caret = caret
        self.placeholder = placeholder
        self.maxLines = maxLines
        self.onPasteFiles = onPasteFiles
    }

    var body: some View {
        ComposerTextBox(text: $text, focused: $focused, insertion: $insertion, height: $height, placeholder: placeholder, maxLines: maxLines,
                        caret: caret, onPasteFiles: onPasteFiles)
            .frame(height: height)
    }
}

struct ComposerTextBox: UIViewRepresentable {
    static let inset: CGFloat = 13
    static var restingHeight: CGFloat { ceil(UIFont.preferredFont(forTextStyle: .body).lineHeight) + inset * 2 }

    @Binding var text: String
    @Binding var focused: Bool
    @Binding var insertion: String?
    @Binding var height: CGFloat
    let placeholder: String
    var maxLines = 8
    var caret: ComposerCaret?
    let onPasteFiles: ([OutgoingAttachment]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    /// The caret for text set from outside: where `caret.place` asks for (used once), else the end.
    private func placeCaret(_ view: PastingTextView) {
        let length = (view.text as NSString).length
        if let wanted = caret?.place {
            caret?.place = nil
            view.selectedRange = NSRange(location: min(max(0, wanted), length), length: 0)
        } else {
            let end = view.endOfDocument
            view.selectedTextRange = view.textRange(from: end, to: end)
        }
        caret?.location = view.selectedRange.location
    }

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
        if caret?.place != nil { placeCaret(view) }
        view.updatePlaceholder()
        view.restyle()
        return view
    }

    func updateUIView(_ view: PastingTextView, context: Context) {
        context.coordinator.parent = self
        view.placeholder.text = placeholder
        if view.text != text {
            // Set from outside (restore, dictation, a call's leftover words, a cleared draft): caret to the end.
            view.text = text
            placeCaret(view)
            view.updatePlaceholder()
            view.restyle()
            measure(view)
            DispatchQueue.main.async {
                view.scrollRangeToVisible(view.selectedRange)
                if view.contentSize.height > view.bounds.height + 1 { view.flashScrollIndicators() }
            }
        }
        if let quoted = insertion {
            // A quote from a message: written in where the caret is, the caret left below it for the reply.
            let r = ComposerMarkdown.insertQuote(quoted, into: view.text, at: view.selectedRange.location)
            view.text = r.text
            view.selectedRange = NSRange(location: min(r.caret, (r.text as NSString).length), length: 0)
            view.updatePlaceholder()
            view.restyle()
            measure(view)
            DispatchQueue.main.async {
                insertion = nil
                if text != r.text { text = r.text }
                view.scrollRangeToVisible(view.selectedRange)
                if !focused { focused = true }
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
            view.restyle()
            if parent.text != view.text { parent.text = view.text }
            parent.measure(view)
        }

        func textViewDidChangeSelection(_ view: UITextView) {
            parent.caret?.location = view.selectedRange.location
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
    /// Quote blocks (runs of ">" lines) as UTF-16 ranges, and the bars drawn beside them.
    private var quoteBlocks: [NSRange] = []
    private var bars: [UIView] = []

    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.width != lastWidth {
            lastWidth = bounds.width
            DispatchQueue.main.async { [weak self] in self?.onWidthChange?(); self?.layoutBars() }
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

    override func traitCollectionDidChange(_ previous: UITraitCollection?) {
        super.traitCollectionDidChange(previous)
        if traitCollection.hasDifferentColorAppearance(comparedTo: previous) { restyle() }
    }

    func updatePlaceholder() { placeholder.isHidden = !text.isEmpty }

    private static let quoteMarker = try! NSRegularExpression(pattern: #"^[ \t]*>[ \t]?"#)

    /// Style ">" lines as quotes. Does nothing while there are no quotes and none are being typed, so ordinary
    /// typing costs nothing extra; skipped during marked (IME) text so composition is not disturbed.
    func restyle() {
        guard markedTextRange == nil, let font else { return }
        let ns = text as NSString
        guard !quoteBlocks.isEmpty || ns.range(of: ">").location != NSNotFound else { return }
        let full = NSRange(location: 0, length: ns.length)
        let base: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor(Theme.Colors.text)]
        let muted = UIColor(Theme.Colors.textSecondary)
        var blocks: [NSRange] = []
        let selection = selectedRange
        textStorage.beginEditing()
        textStorage.setAttributes(base, range: full)
        ns.enumerateSubstrings(in: full, options: [.byParagraphs, .substringNotRequired]) { _, line, _, _ in
            guard let m = Self.quoteMarker.firstMatch(in: ns as String, range: line), m.range.location == line.location else { return }
            self.textStorage.addAttribute(.foregroundColor, value: muted, range: line)
            self.textStorage.addAttribute(.foregroundColor, value: UIColor.clear, range: m.range)
            // Wrapped lines of a quote start where its text does, clear of the bar.
            let indent = (ns.substring(with: m.range) as NSString).size(withAttributes: [.font: font]).width
            let para = NSMutableParagraphStyle()
            para.headIndent = indent
            let paraRange = ns.paragraphRange(for: line)
            self.textStorage.addAttribute(.paragraphStyle, value: para, range: paraRange)
            if let last = blocks.last, last.location + last.length + 1 >= line.location, ns.substring(with: NSRange(location: last.location + last.length, length: line.location - last.location - last.length)).allSatisfy(\.isNewline) {
                blocks[blocks.count - 1] = NSRange(location: last.location, length: line.location + line.length - last.location)
            } else {
                blocks.append(line)
            }
        }
        textStorage.endEditing()
        if selectedRange != selection { selectedRange = selection }
        typingAttributes = base
        quoteBlocks = blocks
        DispatchQueue.main.async { [weak self] in self?.layoutBars() }
    }

    /// One bar per quote block, beside its lines, in the text's own coordinates (so it scrolls with it).
    private func layoutBars() {
        var used = 0
        for block in quoteBlocks {
            guard let start = position(from: beginningOfDocument, offset: block.location),
                  let end = position(from: start, offset: block.length),
                  let range = textRange(from: start, to: end) else { continue }
            let rects = selectionRects(for: range).map(\.rect).filter { !$0.isNull && !$0.isInfinite && $0.height > 0 }
            guard let first = rects.first else { continue }
            let span = rects.dropFirst().reduce(first) { $0.union($1) }
            let bar: UIView
            if used < bars.count { bar = bars[used] } else {
                bar = UIView()
                bar.isUserInteractionEnabled = false
                bar.layer.cornerRadius = 1.5
                addSubview(bar)
                bars.append(bar)
            }
            bar.backgroundColor = UIColor(Theme.Colors.textSecondary).withAlphaComponent(0.5)
            bar.frame = CGRect(x: textContainerInset.left + textContainer.lineFragmentPadding, y: span.minY + 2, width: 3, height: max(0, span.height - 4))
            bar.isHidden = false
            used += 1
        }
        for bar in bars.dropFirst(used) { bar.isHidden = true }
    }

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
