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
    var isCall = false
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
                    .onAppear { MeetingAudio.shared.load(capture: meeting.capture, title: title, api: meeting.api, durationHint: meeting.duration, isCall: isCall) }
                if isCall {
                    CallFramesView(capture: meeting.capture, api: meeting.api)
                        .id(meeting.capture)
                }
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

/// Frame selection follows playback and seeking a frame also moves the player.
private struct CallFramesView: View {
    let capture: String
    let api: ParleyAPI
    @State private var frames: FrameTimeline?
    @Environment(\.verticalSizeClass) private var heightClass

    var body: some View {
        VStack(spacing: 0) {
            if let frames, let index = frames.index(at: MeetingAudio.shared.position) {
                let time = frames.times[index]
                VStack(spacing: 4) {
                    AsyncImage(url: api.frameURL(capture, milliseconds: time)) { phase in
                        if let image = phase.image { image.resizable().scaledToFit() }
                        else if phase.error != nil { Image(systemName: "photo") }
                        else { ProgressView() }
                    }
                    .frame(maxWidth: .infinity).frame(height: heightClass == .compact ? 76 : 168)
                    .accessibilityLabel("Camera frame")
                    HStack {
                        if frames.times.count > 1 {
                            Slider(value: Binding(get: { Double(index) }, set: { value in
                                MeetingAudio.shared.seek(to: Double(frames.times[Int(value)]) / 1000)
                            }), in: 0...Double(frames.times.count - 1), step: 1)
                            .accessibilityLabel("Camera frames")
                        }
                        Text("\(MeetingAudioBar.clock(Double(time) / 1000)) · \(index + 1)/\(frames.times.count)")
                            .font(.caption2.monospacedDigit())
                    }
                }
                .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.xs)
            }
        }
        .task(id: capture) { frames = await api.callFrames(capture) }
    }
}
