import MarkdownUI
import SwiftUI
import UIKit

/// A message's text, selectable in place (2026-12-17, as in Claude's app): long-press selects words, drag the handles
/// to any passage, and the selection menu starts with **Quote**, which writes the passage into the composer as a quote
/// at its caret; Copy and the rest of the system's items follow.
///
/// SwiftUI's own text selection on iOS only copies a whole block, so the text is drawn by a non-editable text view from
/// the markdown, styled to match the `.parley` MarkdownUI theme (paragraphs, headings, lists, block quotes, code, inline
/// styles, links). Tables cannot be drawn well by a text view: they keep MarkdownUI (not partially selectable).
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
                    if part.isTable {
                        Markdown(part.text).markdownTheme(.parley)
                    } else {
                        SelectableAttributedText(text: MarkdownAttributed.render(part.text), onQuote: onQuote, openURL: { openURL($0) })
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
        let view = UITextView(usingTextLayoutManager: true)
        view.isEditable = false
        view.isSelectable = true
        view.isScrollEnabled = false
        view.backgroundColor = .clear
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.linkTextAttributes = [.foregroundColor: UIColor(Theme.Colors.accent)]
        view.delegate = context.coordinator
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        view.setContentHuggingPriority(.defaultHigh, for: .vertical)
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
        var onQuote: (String) -> Void = { _ in }
        var openURL: (URL) -> Void = { _ in }

        func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
            guard range.length > 0 else { return UIMenu(children: suggestedActions) }
            let passage = (textView.text as NSString).substring(with: range).trimmingCharacters(in: .whitespacesAndNewlines)
            let quote = UIAction(title: "Quote", image: UIImage(systemName: "text.quote")) { [weak self, weak textView] _ in
                self?.onQuote(passage)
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
