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
    /// The text view, for live dictation, which writes into it directly as words arrive.
    weak var view: PastingTextView?
}

struct ComposerTextView: View {
    @Binding var text: String
    @Binding var focused: Bool
    @Binding var insertion: String?
    let placeholder: String
    var maxLines = 8
    var caret: ComposerCaret?
    /// Set when the text runs past one line.
    @Binding var multiline: Bool
    let onPasteFiles: ([OutgoingAttachment]) -> Void
    @State private var height = ComposerTextBox.restingHeight

    init(text: Binding<String>, focused: Binding<Bool>, insertion: Binding<String?> = .constant(nil), caret: ComposerCaret? = nil,
         multiline: Binding<Bool> = .constant(false), placeholder: String, maxLines: Int = 8, onPasteFiles: @escaping ([OutgoingAttachment]) -> Void) {
        _multiline = multiline
        _text = text
        _focused = focused
        _insertion = insertion
        self.caret = caret
        self.placeholder = placeholder
        self.maxLines = maxLines
        self.onPasteFiles = onPasteFiles
    }

    var body: some View {
        ComposerTextBox(text: $text, focused: $focused, insertion: $insertion, height: $height, multiline: $multiline,
                        placeholder: placeholder, maxLines: maxLines, caret: caret, onPasteFiles: onPasteFiles)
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
    @Binding var multiline: Bool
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
        let multi = fitting > Self.restingHeight + 1
        if multi != multiline { DispatchQueue.main.async { multiline = multi } }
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
        // Live dictation changes the text from code: report it like typing.
        view.onLiveChange = { [weak view] in
            guard let view else { return }
            let parent = context.coordinator.parent
            if parent.text != view.text { parent.text = view.text }
            parent.measure(view)
            view.scrollRangeToVisible(view.selectedRange)
        }
        caret?.view = view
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
            view.userEdited()
            if parent.text != view.text { parent.text = view.text }
            parent.measure(view)
        }

        func textView(_ view: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
            (view as? PastingTextView)?.userEditing(range, replacement: text)
            return true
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

    // MARK: Live dictation (2026-12-17)
    //
    // While dictating, the text box stays editable. `liveBase` is the text without the phrase in progress; the phrase
    // is drawn muted at `liveAnchor` and replaced on every update; a finished phrase is fitted into the sentence
    // (ComposerMarkdown.spliceDictation) and becomes part of the base, and the caret follows it. If the user types or
    // moves the caret meanwhile, the next words go where the caret is.

    var onLiveChange: (() -> Void)?
    private(set) var isLive = false
    private var originalDraft = ""
    private var originalCaret = 0
    private var liveBase = ""
    private var liveAnchor = 0
    /// Where the phrase in progress is drawn, in the displayed text.
    private var liveSpan: NSRange?
    /// Where this dictation's words began, and whether they are still one untouched passage (two-pass dictation
    /// swaps them for the one-pass transcript only then: any typing during dictation keeps the live text).
    private var liveUntouched = true
    /// The end of the last finished phrase, for the join rule (ComposerMarkdown.pauseStop).
    private var lastFinalEnd: Int?

    func beginLive(at caret: Int?) {
        isLive = true
        liveBase = text
        let length = (text as NSString).length
        liveAnchor = min(max(0, caret ?? length), length)
        liveSpan = nil
        originalDraft = text
        originalCaret = liveAnchor
        liveUntouched = true
        lastFinalEnd = nil
    }

    func liveWords(_ words: String, final: Bool, vocabulary: Set<String>) {
        guard isLive else { return }
        let base = liveBase as NSString
        let anchor = min(liveAnchor, base.length)
        guard !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            // The phrase was dropped: back to the text without it.
            liveSpan = nil
            show(liveBase, muted: nil, caret: anchor)
            return
        }
        // The join with the previous finished phrase: a full stop the pause put there goes (the next words are then
        // fitted as the same sentence: lowercase).
        if final, lastFinalEnd == anchor, ComposerMarkdown.pauseStop(before: base.substring(to: anchor), next: words) {
            let head = base.substring(to: anchor).replacingOccurrences(of: #"\.([ \t]*)$"#, with: "$1", options: .regularExpression)
            liveBase = head + base.substring(from: anchor)
            liveAnchor = (head as NSString).length
            return liveWords(words, final: final, vocabulary: vocabulary, joined: true)
        }
        liveWords(words, final: final, vocabulary: vocabulary, joined: false)
    }

    private func liveWords(_ words: String, final: Bool, vocabulary: Set<String>, joined: Bool) {
        let base = liveBase as NSString
        let anchor = min(liveAnchor, base.length)
        let r = ComposerMarkdown.spliceDictation(words, into: liveBase, at: anchor < base.length ? anchor : nil, vocabulary: vocabulary)
        let end = r.words.location + r.words.length
        if final {
            lastFinalEnd = end
            liveBase = r.text
            liveAnchor = end
            liveSpan = nil
            show(r.text, muted: nil, caret: end)
        } else {
            liveSpan = Self.changedSpan(from: liveBase, to: r.text)
            show(r.text, muted: r.words, caret: end)
        }
    }

    var hasEditedDictation: Bool { isLive && !liveUntouched }
    var canReplayDictation: Bool { isLive && liveUntouched }

    func restartLive() {
        guard isLive, liveUntouched else { return }
        liveSpan = nil
        lastFinalEnd = nil
        liveAnchor = originalCaret
        liveBase = originalDraft
        show(originalDraft, muted: nil, caret: originalCaret)
    }

    func cancelLive() {
        restartLive()
        endLive()
    }

    func endLive(keepInterim: Bool = false) {
        guard isLive else { return }
        if keepInterim { liveSpan = nil }
        lastFinalEnd = nil
        // Clean up: the text without any phrase still in progress, and nothing left muted.
        show(liveSpan != nil ? liveBase : text, muted: nil, caret: liveSpan != nil ? min(liveAnchor, (liveBase as NSString).length) : selectedRange.location)
        isLive = false
        liveSpan = nil
    }

    private func show(_ newText: String, muted: NSRange?, caret: Int) {
        textStorage.beginEditing()
        if text != newText { textStorage.replaceCharacters(in: NSRange(location: 0, length: textStorage.length), with: newText) }
        // Always: a final phrase worded exactly like the muted phrase it replaces leaves the text unchanged, and
        // kept its grey (2026-12-17 device report).
        if let font { textStorage.addAttributes([.font: font, .foregroundColor: UIColor(Theme.Colors.text)], range: NSRange(location: 0, length: textStorage.length)) }
        textStorage.endEditing()
        restyle()
        if let muted, muted.location + muted.length <= textStorage.length {
            textStorage.addAttribute(.foregroundColor, value: UIColor(Theme.Colors.textSecondary), range: muted)
        }
        selectedRange = NSRange(location: min(caret, (text as NSString).length), length: 0)
        if let font { typingAttributes = [.font: font, .foregroundColor: UIColor(Theme.Colors.text)] }
        updatePlaceholder()
        onLiveChange?()
    }

    /// Two-pass dictation: put the one-pass transcript in place of what this dictation wrote live, fitted into the
    /// sentence. Nothing happens if the user typed during the dictation (their edits win).
    func replaceDictated(with text: String, vocabulary: Set<String>) {
        guard isLive, liveUntouched, !text.isEmpty else { return }
        liveSpan = nil
        let r = ComposerMarkdown.spliceDictation(text, into: originalDraft, at: originalCaret, vocabulary: vocabulary)
        liveBase = r.text
        liveAnchor = r.words.location + r.words.length
        show(r.text, muted: nil, caret: liveAnchor)
    }

    /// The user is typing during live dictation: keep the phrase in progress where it is drawn.
    fileprivate func userEditing(_ range: NSRange, replacement: String) {
        if isLive { liveUntouched = false }
        guard isLive, let span = liveSpan else { return }
        let delta = (replacement as NSString).length - range.length
        if range.location + range.length <= span.location {
            liveSpan = NSRange(location: span.location + delta, length: span.length)
        } else if range.location < span.location + span.length {
            // An edit inside the phrase in progress: it is the user's text now.
            liveSpan = nil
        }
    }

    /// After a user edit during live dictation: the base is the text without the phrase in progress, and the next
    /// words go where the caret is.
    fileprivate func userEdited() {
        guard isLive else { return }
        let ns = text as NSString
        var caret = selectedRange.location
        if let span = liveSpan, span.location + span.length <= ns.length {
            liveBase = ns.replacingCharacters(in: span, with: "")
            if caret >= span.location + span.length { caret -= span.length } else if caret > span.location { caret = span.location }
        } else {
            liveBase = text
        }
        liveSpan = nil
        liveAnchor = min(caret, (liveBase as NSString).length)
        lastFinalEnd = nil
    }

    /// The part of `new` that differs from `old` (common prefix and suffix removed), in UTF-16.
    static func changedSpan(from old: String, to new: String) -> NSRange {
        let a = Array(old.utf16), b = Array(new.utf16)
        var prefix = 0
        while prefix < a.count, prefix < b.count, a[prefix] == b[prefix] { prefix += 1 }
        var suffix = 0
        while suffix < a.count - prefix, suffix < b.count - prefix, a[a.count - 1 - suffix] == b[b.count - 1 - suffix] { suffix += 1 }
        return NSRange(location: prefix, length: b.count - prefix - suffix)
    }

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
