import MarkdownUI
import SwiftUI
import UIKit

/// A message's text, selectable in place (2026-12-17, as in Claude's app): long-press selects words, drag the handles
/// to any passage, and the selection menu starts with **Quote**, which writes the passage into the composer as a quote
/// at its caret; Copy and the rest of the system's items follow.
///
/// SwiftUI's own text selection on iOS only copies a whole block, so the text is drawn by a non-editable text view from
/// the markdown, styled to match the `.parley` MarkdownUI theme (paragraphs, headings, lists, block quotes, code, inline
/// styles, links). Tables are drawn by `MarkdownTableView`, sized to the width they get, each cell selectable; image
/// lines keep MarkdownUI.
struct MessageText: View {
    let markdown: String
    var plain = false
    let onQuote: (String) -> Void
    @Environment(\.openURL) private var openURL

    var body: some View {
        if plain {
            SelectableAttributedText(text: MarkdownAttributed.plain(markdown), hugs: true, onQuote: onQuote, openURL: { openURL($0) })
        } else {
            let parts = MarkdownAttributed.splitTables(markdown)
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                    if part.isTable, let table = MarkdownTable.parse(part.text) {
                        MarkdownTableView(table: table, onQuote: onQuote, openURL: { openURL($0) })
                    } else if part.isTable {
                        Markdown(part.text).markdownTheme(.parley)
                    } else {
                        SelectableAttributedText(text: MarkdownAttributed.render(part.text), onQuote: onQuote, openURL: { openURL($0) })
                    }
                }
            }
        }
    }
}

/// Markdown drawn by MarkdownUI (documents, saved messages, replies with no composer to quote into), except its tables,
/// which are drawn by `MarkdownTableView` like a message's.
struct MarkdownWithTables: View {
    let markdown: String
    @Environment(\.openURL) private var openURL

    var body: some View {
        let parts = MarkdownAttributed.splitTables(markdown)
        if !parts.contains(where: { $0.isTable && MarkdownTable.parse($0.text) != nil }) {
            Markdown(markdown).markdownTheme(.parley)
        } else {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(Array(parts.enumerated()), id: \.offset) { _, part in
                    if part.isTable, let table = MarkdownTable.parse(part.text) {
                        MarkdownTableView(table: table, onQuote: nil, openURL: { openURL($0) })
                    } else {
                        Markdown(part.text).markdownTheme(.parley)
                    }
                }
            }
        }
    }
}

/// A non-editable, selectable text view that sizes to its text, with Quote first in its selection menu.
struct SelectableAttributedText: UIViewRepresentable {
    let text: NSAttributedString
    /// As wide as the text (a bubble), not the whole width offered.
    var hugs = false
    let onQuote: (String) -> Void
    let openURL: (URL) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UITextView {
        let view = Self.textView()
        view.delegate = context.coordinator
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.defaultHigh, for: .vertical)
        return view
    }

    /// The non-editable, selectable, borderless text view every message text (and table cell) is drawn by.
    static func textView() -> UITextView {
        let view = MessageTextView(usingTextLayoutManager: true)
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.linkTextAttributes = [.foregroundColor: UIColor(Theme.Colors.accent)]
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.onQuote = onQuote
        context.coordinator.openURL = openURL
        if view.attributedText != text { view.attributedText = text }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: UITextView, context: Context) -> CGSize? {
        let width = proposal.width ?? UIScreen.main.bounds.width - 32
        guard width > 0, width.isFinite else { return nil }
        var w = width
        if hugs {
            let tight = text.boundingRect(with: CGSize(width: width, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil)
            w = min(width, ceil(tight.width) + 1)
        }
        let size = view.sizeThatFits(CGSize(width: w, height: .greatestFiniteMagnitude))
        return CGSize(width: w, height: ceil(size.height))
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        /// nil where there is no composer to quote into: the menu is the system's alone.
        var onQuote: ((String) -> Void)?
        var openURL: (URL) -> Void = { _ in }

        func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
            guard range.length > 0, onQuote != nil else { return UIMenu(children: suggestedActions) }
            let passage = (textView.text as NSString).substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
            let quote = UIAction(title: "Quote", image: UIImage(systemName: "text.quote")) { [weak self, weak textView] _ in
                self?.onQuote?(passage)
                textView?.selectedRange = NSRange(location: 0, length: 0)
            }
            return UIMenu(children: [quote] + suggestedActions)
        }

        /// Links go through the app's URL handling (a chat link opens the chat), not straight to Safari.
        func textView(_ textView: UITextView, primaryActionFor textItem: UITextItem, defaultAction: UIAction) -> UIAction? {
            guard case .link(let url) = textItem.content else { return defaultAction }
            return UIAction { [weak self] _ in self?.openURL(url) }
        }
    }
}

/// A message's text view. A long-press that starts a selection makes it first responder, which takes the keyboard
/// away from the composer and grows the transcript; it tells the transcript list it sits in, which keeps the text
/// still under the finger until the finger lifts (2026-12-31: the follow latch scrolled the list down by the
/// keyboard's height mid-press, and the selection landed on earlier text).
final class MessageTextView: UITextView {
    private var list: ResizeAwareCollectionView? {
        var view = superview
        while let v = view {
            if let list = v as? ResizeAwareCollectionView { return list }
            view = v.superview
        }
        return nil
    }

    override func becomeFirstResponder() -> Bool {
        // Before the composer resigns (inside super), so the list is already holding when the keyboard goes.
        let holder = list
        holder?.selectionStarted(self)
        let became = super.becomeFirstResponder()
        if !became { holder?.selectionEnded(self) }
        return became
    }

    override func resignFirstResponder() -> Bool {
        let resigned = super.resignFirstResponder()
        if resigned { list?.selectionEnded(self) }
        return resigned
    }
}

/// A markdown table at the width it is offered (2026-12-27: MarkdownUI's table, in a sideways scroll view, measured
/// its rows one line tall and then wrapped their text, so rows overlapped and the table ran past both edges of the
/// screen). The column widths come from `TableLayout`; every row is as tall as its tallest cell; a table that cannot
/// be read as columns at this width is stacked as "Header: value" lines. Each cell is its own selectable text view.
struct MarkdownTableView: UIViewRepresentable {
    let table: MarkdownTable
    let onQuote: ((String) -> Void)?
    let openURL: (URL) -> Void

    func makeCoordinator() -> SelectableAttributedText.Coordinator { SelectableAttributedText.Coordinator() }

    func makeUIView(context: Context) -> TableGridView { TableGridView(delegate: context.coordinator) }

    func updateUIView(_ view: TableGridView, context: Context) {
        context.coordinator.onQuote = onQuote
        context.coordinator.openURL = openURL
        view.content = TableContent.make(table)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView view: TableGridView, context: Context) -> CGSize? {
        let width = proposal.width ?? UIScreen.main.bounds.width - 32
        guard width > 0, width.isFinite else { return nil }
        return TableContent.make(table).metrics(width).size
    }
}

/// A table's styled cells and their one-line widths, made once per table and text size; its measurements at each
/// width are kept, so scrolling back to a table (or a reused cell) measures nothing again.
@MainActor
final class TableContent {
    static let padH: CGFloat = 11, padV: CGFloat = 7, line: CGFloat = 1

    struct Metrics {
        let plan: TableLayout.Plan
        /// Grid: header row first, then the body rows. Stacked: one block per body row.
        let rowHeights: [CGFloat]
        let size: CGSize
    }

    let header: [NSAttributedString]
    let rows: [[NSAttributedString]]
    let natural: [CGFloat]
    let minReadable: CGFloat
    private let table: MarkdownTable
    private var measured: [CGFloat: Metrics] = [:]
    private(set) lazy var stacked: [NSAttributedString] = makeStacked()

    private static let cache = NSCache<NSString, TableContent>()
    private static let sizer = SelectableAttributedText.textView()

    static func make(_ table: MarkdownTable) -> TableContent {
        let size = TextSize.points
        let key = "\(size)|\(table.header.joined(separator: "\u{1F}"))|\(table.rows.map { $0.joined(separator: "\u{1F}") }.joined(separator: "\u{1E}"))" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let made = TableContent(table, size: size)
        cache.setObject(made, forKey: key)
        return made
    }

    private init(_ table: MarkdownTable, size: CGFloat) {
        self.table = table
        let header = table.header.map { Self.cell($0, bold: true, size: size) }
        let rows = table.rows.map { $0.map { Self.cell($0, bold: false, size: size) } }
        self.header = header
        self.rows = rows
        natural = header.indices.map { c in
            ([header[c]] + rows.map { $0[c] }).map { Self.oneLineWidth($0) }.max() ?? 0
        }
        let alphabet = NSAttributedString(string: "abcdefghijklmnopqrstuvwxyz", attributes: [.font: UIFont.systemFont(ofSize: size)])
        minReadable = ceil(Self.oneLineWidth(alphabet) / 26 * 9)
    }

    func metrics(_ width: CGFloat) -> Metrics {
        let width = floor(width)
        if let hit = measured[width] { return hit }
        let l = Self.line, padH = Self.padH, padV = Self.padV
        let plan = TableLayout.plan(natural: natural, available: width - l, padding: 2 * padH + l, minReadable: minReadable)
        let result: Metrics
        switch plan {
        case .grid(let widths):
            let heights = TableLayout.rowHeights(([header] + rows).map { row in
                row.enumerated().map { Self.height($1, width: widths[$0]) }
            }, verticalPadding: 2 * padV)
            let w = widths.reduce(0, +) + CGFloat(widths.count) * (2 * padH + l) + l
            result = Metrics(plan: plan, rowHeights: heights, size: CGSize(width: w, height: heights.reduce(0, +) + CGFloat(heights.count + 1) * l))
        case .stacked:
            let text = width - 2 * padH - 2 * l
            let heights = TableLayout.rowHeights(stacked.map { [Self.height($0, width: text)] }, verticalPadding: 2 * padV)
            result = Metrics(plan: plan, rowHeights: heights, size: CGSize(width: width, height: heights.reduce(0, +) + CGFloat(heights.count + 1) * l))
        }
        measured[width] = result
        return result
    }

    /// Each body row as "Header: value" lines (empty cells left out; a table without body rows lists its headers).
    private func makeStacked() -> [NSAttributedString] {
        guard !rows.isEmpty else { return [NSAttributedString(string: table.header.joined(separator: "\n"), attributes: header[0].attributes(at: 0, effectiveRange: nil))] }
        return rows.indices.map { r in
            let out = NSMutableAttributedString()
            for c in header.indices where !table.rows[r][c].isEmpty {
                if out.length > 0 { out.append(NSAttributedString(string: "\n", attributes: rows[r][c].attributes(at: 0, effectiveRange: nil))) }
                out.append(header[c])
                out.append(NSAttributedString(string: ": ", attributes: header[c].attributes(at: 0, effectiveRange: nil)))
                out.append(rows[r][c])
            }
            return out.length > 0 ? out : MarkdownAttributed.plain(" ")
        }
    }

    private static func cell(_ text: String, bold: Bool, size: CGFloat) -> NSAttributedString {
        let rendered = text.isEmpty ? NSAttributedString() : MarkdownAttributed.render(text)
        let out = NSMutableAttributedString(attributedString: rendered.length > 0 ? rendered : MarkdownAttributed.plain(" "))
        let whole = NSRange(location: 0, length: out.length)
        let style = NSMutableParagraphStyle()
        style.lineSpacing = size * 0.15
        out.addAttribute(.paragraphStyle, value: style, range: whole)
        if bold {
            out.enumerateAttribute(.font, in: whole) { value, range, _ in
                guard let font = value as? UIFont else { return }
                out.addAttribute(.font, value: UIFont.systemFont(ofSize: font.pointSize, weight: .semibold), range: range)
            }
        }
        return out
    }

    private static func oneLineWidth(_ text: NSAttributedString) -> CGFloat {
        ceil(text.boundingRect(with: CGSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude),
                               options: [.usesLineFragmentOrigin, .usesFontLeading], context: nil).width)
    }

    /// Measured by the same kind of text view that draws it, so the row fits what is drawn.
    private static func height(_ text: NSAttributedString, width: CGFloat) -> CGFloat {
        sizer.attributedText = text
        return ceil(sizer.sizeThatFits(CGSize(width: max(width, 1), height: .greatestFiniteMagnitude)).height)
    }
}

/// Draws a `TableContent` at its own width: hairlines, alternate row shading as before, a text view per cell.
final class TableGridView: UIView {
    var content: TableContent? { didSet { if content !== oldValue { setNeedsLayout() } } }
    private weak var textDelegate: UITextViewDelegate?
    private var built: (content: ObjectIdentifier, plan: TableLayout.Plan)?
    private var texts: [UITextView] = []

    init(delegate: UITextViewDelegate) {
        textDelegate = delegate
        super.init(frame: .zero)
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let content, bounds.width > 0 else { return }
        let m = content.metrics(bounds.width)
        let l = TableContent.line, padH = TableContent.padH, padV = TableContent.padV
        let cells: [NSAttributedString]
        switch m.plan {
        case .grid: cells = (content.header + content.rows.flatMap { $0 })
        case .stacked: cells = content.stacked
        }
        if built?.content != ObjectIdentifier(content) || built?.plan != m.plan {
            subviews.forEach { $0.removeFromSuperview() }
            texts = cells.map { text in
                let view = SelectableAttributedText.textView()
                view.delegate = textDelegate
                view.attributedText = text
                return view
            }
            built = (ObjectIdentifier(content), m.plan)
        }
        // Shading and hairlines are rebuilt each pass (a few views); the text views stay.
        subviews.filter { !($0 is UITextView) }.forEach { $0.removeFromSuperview() }
        let separator = UIColor(Theme.Colors.separator), stripe = UIColor(Theme.Colors.surface)
        func rule(_ frame: CGRect) {
            let v = UIView(frame: frame)
            v.backgroundColor = separator
            addSubview(v)
        }
        let columns: [CGFloat]
        switch m.plan {
        case .grid(let widths): columns = widths.map { $0 + 2 * padH }
        case .stacked: columns = [m.size.width - 2 * l]
        }
        var y = l
        var index = 0
        for (r, height) in m.rowHeights.enumerated() {
            if r % 2 == 1 {
                let shade = UIView(frame: CGRect(x: l, y: y, width: m.size.width - 2 * l, height: height))
                shade.backgroundColor = stripe
                insertSubview(shade, at: 0)
            }
            var x = l
            for width in columns {
                let text = texts[index]
                if text.superview == nil { addSubview(text) }
                text.frame = CGRect(x: x + padH, y: y + padV, width: width - 2 * padH, height: height - 2 * padV)
                x += width + l
                index += 1
            }
            rule(CGRect(x: 0, y: y - l, width: m.size.width, height: l))
            y += height + l
        }
        rule(CGRect(x: 0, y: y - l, width: m.size.width, height: l))
        var x: CGFloat = 0
        rule(CGRect(x: 0, y: 0, width: l, height: m.size.height))
        for width in columns {
            x += l + width
            rule(CGRect(x: x, y: 0, width: l, height: m.size.height))
        }
    }
}

/// Markdown → styled text for `SelectableAttributedText`, matching the `.parley` theme. Pure; cached by text and size.
enum MarkdownAttributed {
    struct Part { let text: String; let isTable: Bool }

    /// Cut out GFM tables (a header row, a |---| row, and the rows after) and image lines, so MarkdownUI draws them.
    static func splitTables(_ markdown: String) -> [Part] {
        let lines = markdown.components(separatedBy: "\n")
        var parts: [Part] = []
        var current: [String] = []
        var inFence = false
        var i = 0
        func flush(_ table: Bool) {
            let t = current.joined(separator: "\n")
            if !t.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { parts.append(Part(text: t, isTable: table)) }
            current = []
        }
        let separator = #"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$"#
        while i < lines.count {
            let line = lines[i]
            if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") { inFence.toggle() }
            // An image (or video card) line: MarkdownUI draws it.
            if !inFence, line.range(of: #"!\[[^\]]*\]\([^)]+\)"#, options: .regularExpression) != nil {
                flush(false)
                current = [line]
                flush(true)
                i += 1
                continue
            }
            if !inFence, line.contains("|"), i + 1 < lines.count, lines[i + 1].range(of: separator, options: .regularExpression) != nil {
                flush(false)
                current = [line, lines[i + 1]]
                i += 2
                while i < lines.count, lines[i].contains("|"), !lines[i].trimmingCharacters(in: .whitespaces).isEmpty {
                    current.append(lines[i]); i += 1
                }
                flush(true)
                continue
            }
            current.append(line)
            i += 1
        }
        flush(false)
        return parts.isEmpty ? [Part(text: markdown, isTable: false)] : parts
    }

    private static let cache = NSCache<NSString, NSAttributedString>()

    static func plain(_ text: String) -> NSAttributedString {
        NSAttributedString(string: text, attributes: [.font: UIFont.systemFont(ofSize: TextSize.points), .foregroundColor: UIColor(Theme.Colors.text),
                                                      .paragraphStyle: paragraph(spacing: 0, lineSpacing: TextSize.points * 0.26)])
    }

    static func render(_ markdown: String) -> NSAttributedString {
        let size = TextSize.points
        let key = "\(size)|\(markdown)" as NSString
        if let hit = cache.object(forKey: key) { return hit }
        let out = build(markdown, size: size)
        cache.setObject(out, forKey: key)
        return out
    }

    private static func paragraph(spacing: CGFloat, before: CGFloat = 0, lineSpacing: CGFloat, indent: CGFloat = 0, firstIndent: CGFloat? = nil) -> NSParagraphStyle {
        let p = NSMutableParagraphStyle()
        p.paragraphSpacing = spacing
        p.paragraphSpacingBefore = before
        p.lineSpacing = lineSpacing
        p.headIndent = indent
        p.firstLineHeadIndent = firstIndent ?? indent
        return p
    }

    private static func build(_ markdown: String, size: CGFloat) -> NSAttributedString {
        guard let parsed = try? AttributedString(markdown: markdown, options: .init(interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)) else {
            return plain(markdown)
        }
        let textColor = UIColor(Theme.Colors.text), muted = UIColor(Theme.Colors.textSecondary)
        let codeBackground = UIColor(Theme.Colors.surfaceRaised)
        let out = NSMutableAttributedString()
        var lastBlock: PresentationIntent?

        for run in parsed.runs {
            let chunk = String(parsed[run.range].characters)
            let intent = run.presentationIntent
            let kinds = intent?.components.map(\.kind) ?? []
            // A new block (paragraph, heading, list item, quote, code block): start a new line.
            if intent != lastBlock {
                if out.length > 0 { out.append(NSAttributedString(string: "\n")) }
                lastBlock = intent
                // List item prefix: "• " or "n. ", indented by nesting depth.
                let depth = kinds.filter { if case .orderedList = $0 { return true }; if case .unorderedList = $0 { return true }; return false }.count
                if let item = kinds.first(where: { if case .listItem = $0 { return true }; return false }), depth > 0 {
                    var marker = "•"
                    if case .listItem(let ordinal) = item, kinds.contains(where: { if case .orderedList = $0 { return true }; return false }) {
                        marker = "\(ordinal)."
                    }
                    let indent = CGFloat(depth) * size * 1.3
                    out.append(NSAttributedString(string: marker + "\t", attributes: [
                        .font: UIFont.systemFont(ofSize: size), .foregroundColor: textColor,
                        .paragraphStyle: listParagraph(indent: indent, size: size),
                    ]))
                }
            }

            var font = UIFont.systemFont(ofSize: size)
            var color = textColor
            var style = paragraph(spacing: size * 0.7, lineSpacing: size * 0.26)
            var background: UIColor?
            for kind in kinds {
                switch kind {
                case .header(let level):
                    let scale: CGFloat = level == 1 ? 1.4 : level == 2 ? 1.2 : 1.05
                    font = .systemFont(ofSize: size * scale, weight: .semibold)
                    style = paragraph(spacing: size * 0.45, before: size * 0.8, lineSpacing: size * 0.15)
                case .codeBlock:
                    font = .monospacedSystemFont(ofSize: size * 0.85, weight: .regular)
                    background = codeBackground
                    style = paragraph(spacing: size * 0.7, lineSpacing: size * 0.15, indent: 8)
                case .blockQuote:
                    color = muted
                    style = paragraph(spacing: size * 0.7, lineSpacing: size * 0.26, indent: size * 0.9)
                case .listItem:
                    let depth = kinds.filter { if case .orderedList = $0 { return true }; if case .unorderedList = $0 { return true }; return false }.count
                    style = listParagraph(indent: CGFloat(depth) * size * 1.3, size: size)
                default: break
                }
            }
            if let inline = run.inlinePresentationIntent {
                if inline.contains(.code) {
                    font = .monospacedSystemFont(ofSize: size * 0.88, weight: .regular)
                    background = codeBackground
                } else {
                    var traits: UIFontDescriptor.SymbolicTraits = []
                    if inline.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
                    if inline.contains(.emphasized) { traits.insert(.traitItalic) }
                    if !traits.isEmpty, let d = font.fontDescriptor.withSymbolicTraits(traits) { font = UIFont(descriptor: d, size: font.pointSize) }
                }
            }
            var attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: color, .paragraphStyle: style]
            if let background { attrs[.backgroundColor] = background }
            if let link = run.link { attrs[.link] = link }
            if run.inlinePresentationIntent?.contains(.strikethrough) == true { attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            out.append(NSAttributedString(string: chunk, attributes: attrs))
        }
        return out
    }

    /// A list item: the marker at the indent, wrapped lines aligned with the text after it.
    private static func listParagraph(indent: CGFloat, size: CGFloat) -> NSParagraphStyle {
        let p = NSMutableParagraphStyle()
        p.firstLineHeadIndent = max(0, indent - size * 1.3)
        p.headIndent = indent
        p.tabStops = [NSTextTab(textAlignment: .left, location: indent)]
        p.defaultTabInterval = indent
        p.paragraphSpacing = size * 0.25
        p.lineSpacing = size * 0.26
        return p
    }
}
