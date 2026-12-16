import SwiftUI

/// Meetings: record one, and read the ones already recorded.
struct MeetingsScreen: View {
    let api: ParleyAPI
    /// Open a meeting's chat (where its transcript was filed and can be discussed).
    let openChat: (String, String) -> Void
    @State private var captures: [Capture] = []
    @State private var loaded = false
    @State private var failure: String?
    @State private var confirmDiscard = false
    private var recorder: MeetingRecorder { MeetingRecorder.shared }

    var body: some View {
        List {
            Section {
                if recorder.isBusy {
                    RecordingCard(recorder: recorder, confirmDiscard: $confirmDiscard)
                } else {
                    Button {
                        Task { await recorder.start() }
                    } label: {
                        Label("Record a meeting", systemImage: "record.circle").font(Theme.Fonts.body.weight(.semibold))
                            .foregroundStyle(Theme.Colors.danger).frame(maxWidth: .infinity)
                    }
                }
                if let error = recorder.error { Text(error).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger) }
                if !recorder.isBusy, recorder.pendingUploads > 0 {
                    Label("\(recorder.pendingUploads) audio file\(recorder.pendingUploads == 1 ? "" : "s") from an earlier meeting still to send", systemImage: "arrow.up.circle")
                        .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                }
            } footer: {
                Text("Recording carries on with the phone locked. Audio is sent as it is recorded and transcribed when you stop.")
            }
            if let failure, captures.isEmpty {
                ContentUnavailableView("Couldn't load meetings", systemImage: "exclamationmark.triangle", description: Text(failure)).listRowBackground(Color.clear)
            } else if !loaded {
                ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear)
            }
            ForEach(DateBuckets.group(captures.filter { !$0.failed }, by: \.started), id: \.title) { section in
                Section(section.title) {
                    ForEach(section.items) { capture in
                        NavigationLink { MeetingDetail(api: api, capture: capture, openChat: openChat) } label: { MeetingRow(capture: capture) }
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.Colors.bg)
        .navigationTitle("Meetings")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
        .onChange(of: recorder.phase) { _, phase in if phase == .idle { Task { await load() } } }
        .confirmationDialog("Discard this recording?", isPresented: $confirmDiscard, titleVisibility: .visible) {
            Button("Discard recording", role: .destructive) { Task { await recorder.discard() } }
        } message: { Text("Nothing will be transcribed.") }
    }

    private func load() async {
        do { captures = try await api.captures(); failure = nil } catch is CancellationError {} catch { failure = error.localizedDescription }
        loaded = true
    }
}

struct MeetingRow: View {
    let capture: Capture

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(capture.title).font(Theme.Fonts.body).lineLimit(2)
            HStack(spacing: 4) {
                if capture.isLive { Text("Recording").foregroundStyle(Theme.Colors.danger) }
                if let started = capture.started { Text(started.formatted(date: .abbreviated, time: .shortened)) }
                if let ms = capture.durationMs, ms > 0 { Text("· " + Format.duration(ms / 1000)) }
            }
            .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
        }
    }
}

/// The meeting being recorded: how long, whether the microphone is live, and the way out.
struct RecordingCard: View {
    let recorder: MeetingRecorder
    @Binding var confirmDiscard: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            HStack(spacing: Theme.Space.sm) {
                Circle().fill(recorder.phase == .recording ? Theme.Colors.danger : Color.orange).frame(width: 10, height: 10)
                Text(headline).font(Theme.Fonts.body.weight(.semibold))
                Spacer()
                if let since = recorder.startedAt, recorder.isRecording {
                    Text(since, style: .timer).font(Theme.Fonts.body.monospacedDigit()).foregroundStyle(Theme.Colors.textSecondary)
                }
            }
            if !recorder.title.isEmpty { Text(recorder.title).font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary) }
            if let detail { Text(detail).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary) }
            if recorder.isRecording {
                HStack {
                    Button(role: .destructive) { confirmDiscard = true } label: { Text("Discard").frame(maxWidth: .infinity) }
                    Button { Task { await recorder.stop() } } label: { Label("Stop", systemImage: "stop.fill").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent).tint(Theme.Colors.danger)
                }
                .buttonStyle(.bordered)
            }
        }
        .padding(.vertical, Theme.Space.xs)
    }

    private var headline: String {
        switch recorder.phase {
        case .starting: return "Starting the microphone…"
        case .recording: return "Recording"
        case .interrupted: return "Recording paused"
        case .finishing: return "Sending the last of the audio…"
        case .idle: return ""
        }
    }

    private var detail: String? {
        switch recorder.phase {
        case .interrupted: return "Something else is using the microphone. Recording resumes by itself when it is free."
        case .finishing: return recorder.offline ? "No connection. It will be sent when there is one; you can close the app." : "\(recorder.pendingUploads) file\(recorder.pendingUploads == 1 ? "" : "s") to go. The transcript follows."
        case .recording where recorder.offline: return "No connection: recording on the phone, \(recorder.pendingUploads) file\(recorder.pendingUploads == 1 ? "" : "s") waiting to send."
        default: return nil
        }
    }
}

/// A small bar shown over the chat list while a meeting is being recorded, so it is never forgotten.
struct RecordingPill: View {
    let recorder: MeetingRecorder
    let open: () -> Void

    var body: some View {
        if recorder.isBusy {
            Button(action: open) {
                HStack(spacing: Theme.Space.sm) {
                    Circle().fill(recorder.phase == .recording ? Theme.Colors.danger : Color.orange).frame(width: 8, height: 8)
                    Text(recorder.phase == .finishing ? "Sending meeting audio…" : recorder.phase == .interrupted ? "Recording paused" : "Recording")
                        .font(Theme.Fonts.caption.weight(.semibold))
                    if let since = recorder.startedAt, recorder.isRecording { Text(since, style: .timer).font(Theme.Fonts.caption.monospacedDigit()) }
                }
                .foregroundStyle(Theme.Colors.text)
                .padding(.horizontal, Theme.Space.md).padding(.vertical, 7)
                .background(Theme.Colors.surfaceRaised, in: Capsule())
            }
            .buttonStyle(.plain)
            .padding(.vertical, Theme.Space.xs)
        }
    }
}

struct MeetingDetail: View {
    let api: ParleyAPI
    let capture: Capture
    let openChat: (String, String) -> Void
    @State private var transcript: String?
    @State private var loaded = false

    /// "Meeting · 15 Dec 11:54 · 20:00".
    private var meta: String {
        var bits = ["Meeting"]
        if let start = capture.startedAt { bits.append(Date(timeIntervalSince1970: start > 1e12 ? start / 1000 : start).formatted(date: .abbreviated, time: .shortened)) }
        if let ms = capture.durationMs { bits.append(MeetingAudioBar.clock(ms / 1000)) }
        return bits.joined(separator: " · ")
    }

    var body: some View {
        Group {
            if let transcript {
                DocumentView(title: capture.title, text: transcript,
                             meeting: (capture.id, api, capture.durationMs.map { $0 / 1000 }), meta: meta)
            } else if loaded {
                ContentUnavailableView(capture.isLive ? "Still recording" : "No transcript yet", systemImage: "waveform",
                                       description: Text(capture.isLive ? "The transcript appears once the meeting is stopped." : "It may still be transcribing. Pull down on the list to check again."))
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.Colors.bg)
        .documentChrome(title: capture.title, kind: .meeting, shareText: transcript,
                        openChat: capture.linkedChat.map { chat in { DocOpener.shared.showInChat(chat, key: capture.artifactID, title: capture.title) } },
                        meeting: (capture.id, api))
        .task {
            transcript = try? await api.captureTranscript(capture.id)
            loaded = true
        }
    }
}

/// The meeting being recorded, from the pill: how it is going, Stop, Discard.
struct RecordingSheet: View {
    let recorder: MeetingRecorder
    @State private var confirmDiscard = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            RecordingCard(recorder: recorder, confirmDiscard: $confirmDiscard)
            if let error = recorder.error { Text(error).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger) }
            Text("Recording carries on with the phone locked. Audio is sent as it is recorded and transcribed when you stop.")
                .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
        }
        .padding(Theme.Space.xl)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Theme.Colors.bg)
        .presentationDetents([.height(260)])
        .onChange(of: recorder.phase) { _, phase in if phase == .idle { dismiss() } }
        .confirmationDialog("Discard this recording?", isPresented: $confirmDiscard, titleVisibility: .visible) {
            Button("Discard recording", role: .destructive) { Task { await recorder.discard() } }
        } message: { Text("Nothing will be transcribed.") }
    }
}

/// Every recorded meeting, inside the Documents tab: closed until asked for, loaded only then, searchable, and
/// shown a page at a time so a long history stays quick.
struct MeetingsLibrary: View {
    let api: ParleyAPI
    let openChat: (String, String) -> Void
    @State private var expanded = false
    @State private var captures: [Capture]?
    @State private var query = ""
    @State private var shown = 20

    private var matches: [Capture] {
        let all = (captures ?? []).filter { !$0.failed }
        let q = query.trimmingCharacters(in: .whitespaces)
        return q.isEmpty ? all : all.filter { $0.title.localizedCaseInsensitiveContains(q) }
    }

    var body: some View {
        Section {
            Button {
                withAnimation(.snappy) { expanded.toggle() }
            } label: {
                HStack {
                    Label("Meetings", systemImage: "waveform").foregroundStyle(Theme.Colors.text)
                    Spacer()
                    if let captures { Text("\(captures.filter { !$0.failed }.count)").foregroundStyle(Theme.Colors.textSecondary) }
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Theme.Colors.textSecondary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if expanded {
                if captures == nil {
                    ProgressView().frame(maxWidth: .infinity)
                } else {
                    TextField("Search meetings", text: $query).autocorrectionDisabled()
                    ForEach(matches.prefix(shown)) { capture in
                        NavigationLink { MeetingDetail(api: api, capture: capture, openChat: openChat) } label: { MeetingRow(capture: capture) }
                    }
                    if matches.count > shown {
                        Button("Show more (\(matches.count - shown) older)") { shown += 30 }
                    } else if matches.isEmpty {
                        Text(query.isEmpty ? "No meetings recorded yet." : "No meeting matches.").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                    }
                }
            }
        }
        .task(id: expanded) {
            guard expanded else { return }
            if let fresh = try? await api.captures() { captures = fresh } else if captures == nil { captures = [] }
        }
        .onChange(of: query) { _, _ in shown = 20 }
    }
}
