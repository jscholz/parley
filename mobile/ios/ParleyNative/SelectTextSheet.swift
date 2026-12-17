import SwiftUI
import UIKit

/// "Select text" for a message (2026-12-17, as Claude's app does): the message in a selectable text view, where
/// any passage can be selected; the selection menu offers Copy and **Quote**, which writes the passage into the
/// composer as a quote at its caret and closes the sheet.
struct SelectTextSheet: View {
    let text: String
    let onQuote: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            SelectableText(text: text) { passage in
                onQuote(passage)
                dismiss()
            }
            .padding(.horizontal, Theme.Space.md)
            .background(Theme.Colors.bg)
            .navigationTitle("Select text")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .tint(Theme.Colors.accent)
        .presentationDetents([.medium, .large])
    }
}

/// A read-only text view whose selection menu has Quote first.
private struct SelectableText: UIViewRepresentable {
    let text: String
    let onQuote: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(onQuote: onQuote) }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView()
        view.isEditable = false
        view.isSelectable = true
        view.backgroundColor = .clear
        view.textContainerInset = UIEdgeInsets(top: 16, left: 0, bottom: 24, right: 0)
        view.delegate = context.coordinator
        view.attributedText = Self.render(text)
        view.dataDetectorTypes = [.link]
        return view
    }

    func updateUIView(_ view: UITextView, context: Context) { context.coordinator.onQuote = onQuote }

    /// The message's markdown, inline styles kept (bold, italic, code, links), line breaks as written.
    static func render(_ text: String) -> NSAttributedString {
        let size = TextSize.points
        let base = UIFont.systemFont(ofSize: size)
        let parsed = (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
        let out = NSMutableAttributedString(string: String(parsed.characters))
        out.addAttributes([.font: base, .foregroundColor: UIColor(Theme.Colors.text)], range: NSRange(location: 0, length: out.length))
        var offset = 0
        for run in parsed.runs {
            let length = NSString(string: String(parsed[run.range].characters)).length
            let range = NSRange(location: offset, length: length)
            if let intent = run.inlinePresentationIntent {
                var traits: UIFontDescriptor.SymbolicTraits = []
                if intent.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
                if intent.contains(.emphasized) { traits.insert(.traitItalic) }
                if intent.contains(.code) {
                    out.addAttribute(.font, value: UIFont.monospacedSystemFont(ofSize: size - 1, weight: .regular), range: range)
                } else if !traits.isEmpty, let d = base.fontDescriptor.withSymbolicTraits(traits) {
                    out.addAttribute(.font, value: UIFont(descriptor: d, size: size), range: range)
                }
            }
            if let link = run.link { out.addAttribute(.link, value: link, range: range) }
            offset += length
        }
        return out
    }

    final class Coordinator: NSObject, UITextViewDelegate {
        var onQuote: (String) -> Void
        init(onQuote: @escaping (String) -> Void) { self.onQuote = onQuote }

        func textView(_ textView: UITextView, editMenuForTextIn range: NSRange, suggestedActions: [UIMenuElement]) -> UIMenu? {
            guard range.length > 0 else { return UIMenu(children: suggestedActions) }
            let passage = (textView.text as NSString).substring(with: range)
            let quote = UIAction(title: "Quote", image: UIImage(systemName: "text.quote")) { [weak self] _ in
                self?.onQuote(passage.trimmingCharacters(in: .whitespacesAndNewlines))
            }
            return UIMenu(children: [quote] + suggestedActions)
        }
    }
}
