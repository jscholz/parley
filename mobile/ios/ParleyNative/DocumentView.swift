import MarkdownUI
import SwiftUI

/// A document to read: a meeting transcript or something the agent wrote. Markdown is drawn a piece at a time so
/// long documents open at once; plain text is shown as it is.
struct DocumentView: View {
    let title: String
    let text: String
    var markdown = true
    /// A meeting transcript: the audio player sits at the top and timestamps seek it.
    var meeting: (capture: String, api: ParleyAPI, duration: Double?)? = nil
    /// The line under the title: kind and when ("Meeting · 15 Dec 11:54 · 20:00").
    var meta: String? = nil
    @State private var chunks: [String] = []

    var body: some View {
        VStack(spacing: 0) {
            if let meta {
                Text(meta).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.xs)
            }
            if let meeting {
                MeetingAudioBar(audio: MeetingAudio.shared)
                    .onAppear { MeetingAudio.shared.load(capture: meeting.capture, title: title, api: meeting.api, durationHint: meeting.duration) }
            }
            scroll
        }
        .environment(\.openURL, OpenURLAction { url in
            guard url.scheme == TranscriptSeek.scheme, let s = Double(url.host() ?? "") else { return .systemAction }
            MeetingAudio.shared.seek(to: s, play: true)
            return .handled
        })
    }

    private var scroll: some View {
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
        .task(id: text) { chunks = MarkdownChunks.split(meeting == nil ? text : TranscriptSeek.linkify(text)) }
    }
}
