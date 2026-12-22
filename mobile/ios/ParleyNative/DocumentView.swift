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
    var liveMeeting = false
    @State private var rows: [MeetingBubble] = []
    @State private var started: Date?
    @State private var editing: String?
    @State private var newName = ""
    @State private var renamed: [String: String] = [:]
    @State private var failed = false
    private var live: Bool {
        guard let meeting else { return false }
        if text.contains("_Recorded ") { return false }
        return liveMeeting || text.contains("_Live transcript —") || MeetingRecorder.shared.captureID == meeting.capture
    }

    @State private var following = true
    @State private var chunks: [String] = []

    var body: some View {
        VStack(spacing: 0) {
            if let meta {
                Text(meta).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.xs)
            }
            if let meeting, !live, !MeetingRecorder.shared.isRecording {
                MeetingAudioBar(audio: MeetingAudio.shared)
                    .onAppear { MeetingAudio.shared.load(capture: meeting.capture, title: title, api: meeting.api, durationHint: meeting.duration) }
            }
            scroll
        }
        .environment(\.openURL, OpenURLAction { url in
            guard url.scheme == TranscriptSeek.scheme, let s = Double(url.host() ?? "") else { return .systemAction }
            guard !live, !MeetingRecorder.shared.isRecording else { return .handled }
            MeetingAudio.shared.seek(to: s, play: true)
            return .handled
        })
    }

    private var scroll: some View {
        ScrollViewReader { reader in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: meeting == nil ? Theme.Space.md : 4) {
                    if meeting != nil {
                        ForEach(rows) { row in bubble(row).padding(.top, row.header ? 6 : 0) }
                    } else if markdown {
                        ForEach(Array(chunks.enumerated()), id: \.offset) { _, chunk in
                            Markdown(chunk).markdownTheme(.parley).textSelection(.enabled)
                        }
                    } else {
                        Text(text).font(.system(size: TextSize.points - 2, design: .monospaced)).textSelection(.enabled)
                    }
                    if meeting != nil {
                        // VERIFY-COMPILE: Check iOS 18 scroll visibility for the lazy end marker.
                        Color.clear.frame(height: 1).id("end")
                            .onScrollVisibilityChange { following = $0 }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(Theme.Space.lg)
            }
            .background(Theme.Colors.bg)
            .task(id: live) {
                guard let meeting, live else { started = nil; return }
                if MeetingRecorder.shared.captureID == meeting.capture { started = MeetingRecorder.shared.startedAt }
                else if let date = await meeting.api.meetingStart(meeting.capture), !Task.isCancelled { started = date }
            }
            .onChange(of: started) { _, date in rows = MeetingBubble.parse(text, start: date) }
            .onChange(of: text, initial: true) { _, value in
                guard meeting != nil else { chunks = MarkdownChunks.split(value); return }
                rows = MeetingBubble.parse(value, start: started)
                for row in rows {
                    if let key = row.speaker, renamed[key] == (row.name ?? "") { renamed[key] = nil }
                }
                if following && live { Task { @MainActor in reader.scrollTo("end", anchor: .bottom) } }
            }
            .alert("Rename speaker", isPresented: Binding(get: { editing != nil }, set: { if !$0 { editing = nil } })) {
                TextField("Clear to reset", text: $newName)
                Button("Save") { rename(newName.trimmingCharacters(in: .whitespacesAndNewlines)) }
                Button("This is me") { rename("You") }
                Button("Cancel", role: .cancel) {}
            }
            .alert("Couldn’t rename speaker. Try a short name without special characters.", isPresented: $failed) {}
        }
    }

    private func rename(_ value: String) {
        guard let meeting, let id = editing else { return }
        Task {
            do {
                try await meeting.api.renameSpeaker(meeting.capture, speaker: id, name: value)
                renamed[id] = value
            } catch { failed = true }
        }
    }

    // VERIFY-COMPILE: check the rename alert and label contrast in both appearances.
    private func speakerColor(_ row: MeetingBubble, name: String) -> Color {
        if row.isAgent { return .purple }
        if name == "You" { return Theme.Colors.accent }
        guard let index = row.paletteIndex else { return Theme.Colors.textSecondary }
        let palette: [Color] = [.teal, .blue, .orange, .pink, .green, .cyan]
        return palette[index]
    }

    @ViewBuilder private func bubble(_ row: MeetingBubble) -> some View {
        if row.note {
            Markdown(TranscriptSeek.linkify(row.text)).markdownTheme(.parley)
        } else {
            let name = row.speaker.flatMap { renamed[$0] } ?? row.name ?? ""
            let color = speakerColor(row, name: name)
            HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                Group {
                    if let time = row.timestamp {
                        Button {
                            MeetingAudio.shared.seek(to: Double(time), play: true)
                        } label: {
                            if live, let started {
                                Text(started.addingTimeInterval(Double(time)), format: .dateTime.hour().minute())
                            } else { Text(MeetingAudioBar.clock(Double(time))) }
                        }
                        .disabled(live || MeetingRecorder.shared.isRecording)
                    } else { Color.clear.frame(height: 1) }
                }
                .font(.caption2.monospacedDigit()).foregroundStyle(Theme.Colors.textSecondary).frame(width: 60)
                VStack(alignment: .leading, spacing: 4) {
                    if row.header {
                        Group {
                            if let id = row.speaker {
                                Button(name.isEmpty ? row.unnamedLabel : name) {
                                    newName = name
                                    editing = id
                                }.buttonStyle(.plain)
                            } else {
                                Text(name.isEmpty ? row.unnamedLabel : name)
                            }
                        }.font(.caption2.bold()).foregroundStyle(color)
                    }
                    Text(verbatim: row.text).textSelection(.enabled)
                        .font(.system(size: 14))
                        .padding(.vertical, 6).padding(.horizontal, 10)
                        .background(color.opacity(0.11), in: RoundedRectangle(cornerRadius: 12))
                        .opacity(row.draft && live ? 0.7 : 1)
                }
            }
        }
    }
}

struct CallPlayback: Identifiable {
    let id: String
    let card: MessageRow.Artifact
}

/// A chat attachment. Live calls can be inspected without starting another audio session.
struct CallPlayer: View {
    let recording: CallPlayback
    let api: ParleyAPI
    let call: CallSession
    @Environment(\.dismiss) private var dismiss
    @State private var details: CallRecording?
    @State private var frames: FrameTimeline?
    @State private var loaded = false
    @State private var previewTime = 0.0

    private var live: Bool {
        call.live.captureID == recording.id || (details?.live ?? recording.card.live)
    }

    private var textOnly: Bool { details?.textOnly == true || recording.card.textOnly == true }
    private var canPlay: Bool { loaded && !textOnly && !live && !call.isActive }
    private var position: Double { canPlay ? MeetingAudio.shared.position : previewTime }

    private func seek(_ time: Double) {
        if canPlay { MeetingAudio.shared.seek(to: time) }
        else { previewTime = time }
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if canPlay {
                    MeetingAudioBar(audio: MeetingAudio.shared)
                        .onAppear {
                            MeetingAudio.shared.load(capture: recording.id, title: recording.card.title, api: api,
                                                     durationHint: details?.duration ?? recording.card.durationMS.map { $0 / 1000 }, isCall: true)
                        }
                } else if loaded && !textOnly {
                    Text(live ? "Recording · playback available after the call" : "Playback available after the call")
                        .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                }
                if !textOnly, let frames, !frames.times.isEmpty {
                    CallFramesView(capture: recording.id, api: api, frames: frames, position: position, seek: seek)
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: Theme.Space.md) {
                        if let details, !details.lines.isEmpty {
                            ForEach(details.lines.indices, id: \.self) { index in
                                let line = details.lines[index]
                                Button { seek(Double(line.seconds)) } label: {
                                    HStack(alignment: .firstTextBaseline, spacing: Theme.Space.sm) {
                                        Text(MeetingAudioBar.clock(Double(line.seconds))).monospacedDigit()
                                            .foregroundStyle(Theme.Colors.accent)
                                        (Text(line.speaker + "  ").bold() + Text(line.text))
                                            .foregroundStyle(Theme.Colors.text).multilineTextAlignment(.leading)
                                    }
                                    .font(Theme.Fonts.small)
                                }
                                .buttonStyle(.plain)
                                .disabled(textOnly)
                            }
                        } else if loaded {
                            Text(live ? "Nothing said yet." : details == nil ? "Call lines unavailable." : "Nothing was said.")
                                .foregroundStyle(Theme.Colors.textSecondary)
                        } else {
                            ProgressView()
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(Theme.Space.lg)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if call.isActive { CallBar(call: call).background(Theme.Colors.surface) }
            }
            .background(Theme.Colors.bg)
            .navigationTitle("Live call")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } } }
            .task(id: recording.id) {
                repeat {
                    let next = await api.callRecording(recording.id)
                    guard !Task.isCancelled else { return }
                    if let next { details = next }
                    if !textOnly { frames = await api.callFrames(recording.id) }
                    loaded = true
                    if !live { return }
                    try? await Task.sleep(for: .seconds(4))
                } while !Task.isCancelled
            }
        }
        .tint(Theme.Colors.accent)
        .presentationDetents(call.isActive ? [.large] : [.medium, .large])
    }
}

/// Keep the previous frame visible while loading. A drag previews frames but
/// commits only one audio seek, even if the timeline grows during the gesture.
private struct CallFramesView: View {
    let capture: String
    let api: ParleyAPI
    let frames: FrameTimeline
    let position: Double
    let seek: (Double) -> Void
    @State private var dragging: Double?
    @State private var image: UIImage?
    @State private var failed = false
    @Environment(\.verticalSizeClass) private var heightClass

    var body: some View {
        if let index = dragging.flatMap(frames.sliderIndex) ?? frames.index(at: position) {
            let time = frames.times[index]
            VStack(spacing: 4) {
                Group {
                    if let image { Image(uiImage: image).resizable().scaledToFit() }
                    else if failed { Image(systemName: "photo") }
                    else { ProgressView() }
                }
                .frame(maxWidth: .infinity).frame(height: heightClass == .compact ? 76 : 140)
                .accessibilityLabel("Camera frame")
                .task(id: time) {
                    if dragging != nil { try? await Task.sleep(for: .milliseconds(120)) }
                    guard !Task.isCancelled else { return }
                    let url = api.frameURL(capture, milliseconds: time)
                    let result = try? await api.session.data(from: url)
                    guard !Task.isCancelled else { return }
                    if let result, let next = UIImage(data: result.0) {
                        image = next
                        failed = false
                    } else { failed = true }
                }
                HStack {
                    if frames.times.count > 1 {
                        Slider(value: Binding(get: { Double(index) }, set: { dragging = $0 }),
                               in: 0...Double(frames.times.count - 1), step: 1) { editing in
                            if !editing, let value = dragging, let selected = frames.sliderIndex(value) {
                                dragging = nil
                                seek(Double(frames.times[selected]) / 1000)
                            }
                        }
                        .accessibilityLabel("Camera frames")
                    }
                    Text("\(MeetingAudioBar.clock(Double(time) / 1000)) · \(index + 1)/\(frames.times.count)")
                        .font(.caption2.monospacedDigit())
                }
            }
            .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.xs)
        }
    }
}


extension View {
    /// Fetch on open and replay gaps. A newer stream update wins over a slow GET.
    @MainActor func meetingUpdates(_ id: String?, title: String, api: ParleyAPI, store: DocShelfStore,
                        receive: @escaping @MainActor (DocContent?) -> Void) -> some View {
        modifier(MeetingUpdates(id: id, title: title, api: api, store: store, receive: receive))
    }
}

// VERIFY-COMPILE: Check main-actor isolation of the SwiftUI modifier and its update callback.
@MainActor private struct MeetingUpdates: ViewModifier {
    let id: String?
    let title: String
    let api: ParleyAPI
    let store: DocShelfStore
    let receive: @MainActor (DocContent?) -> Void
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        let pushed = id.flatMap { store.transcript($0) }
        content
            .onChange(of: pushed, initial: true) { _, update in
                if let update { receive(update) }
            }
            .task(id: store.streamGap) {
                await refresh()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .active { Task { await refresh() } }
            }
    }

    @MainActor private func refresh() async {
        guard let id else { return }
        let before = store.meetingDocs[id]
        let result = try? await api.captureTranscript(id)
        guard !Task.isCancelled, before == store.meetingDocs[id] else { return }
        if let result {
            receive(DocContent(title: before?.title ?? title, content: result, format: "markdown"))
        } else if before == nil {
            receive(nil)
        }
    }
}
