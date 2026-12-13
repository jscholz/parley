import MarkdownUI
import SwiftUI

/// A document to read: a meeting transcript or something the agent wrote. Markdown is drawn a piece at a time so
/// long documents open at once; plain text is shown as it is.
struct DocumentView: View {
    let title: String
    let text: String
    var markdown = true
    @State private var chunks: [String] = []

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: Theme.Space.md) {
                if markdown {
                    ForEach(Array(chunks.enumerated()), id: \.offset) { _, chunk in
                        Markdown(chunk).markdownTheme(.parley).textSelection(.enabled)
                    }
                } else {
                    Text(text).font(.system(size: TextSize.points - 2, design: .monospaced)).textSelection(.enabled)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Theme.Space.lg)
        }
        .background(Theme.Colors.bg)
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) { ShareLink(item: text) { Image(systemName: "square.and.arrow.up") } }
        }
        .task(id: text) { chunks = MarkdownChunks.split(text) }
    }
}
