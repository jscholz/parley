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
    @Environment(CallSession.self) private var call
    private var recorder: MeetingRecorder { MeetingRecorder.shared }

    var body: some View {
        List {
            Section {
                if recorder.isBusy {
                    RecordingCard(recorder: recorder, confirmDiscard: $confirmDiscard)
                } else {
                    MeetingStart(api: api) { Task { await recorder.start(styles: call.styles, landing: true) } }
                }
                if let error = recorder.error { Text(error).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger) }
                if !recorder.isBusy, recorder.pendingUploads > 0 {
                    Label("\(recorder.pendingUploads) audio file\(recorder.pendingUploads == 1 ? "" : "s") from an earlier meeting still to send", systemImage: "arrow.up.circle")
                        .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                }
            } footer: {
                Text("Audio continues with the phone locked. The transcript updates as audio arrives. Video saves one photo per second while the app is in front.")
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
        .onReceive(NotificationCenter.default.publisher(for: .meetingDeleted)) { event in
            captures.removeAll { $0.id == (event.object as? String) }
        }
        .refreshable { await load() }
        .onChange(of: recorder.phase) { _, phase in if phase == .idle { Task { await load() } } }
        .confirmationDialog("Discard this recording?", isPresented: $confirmDiscard, titleVisibility: .visible) {
            Button("Discard recording", role: .destructive) { Task { await recorder.discard() } }
        } message: { Text("This moves the recording to Recently Deleted.") }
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
                if recorder.startedAt != nil, recorder.isRecording {
                    RecordingTime(recorder: recorder).font(Theme.Fonts.body.monospacedDigit()).foregroundStyle(Theme.Colors.textSecondary)
                }
            }
            if !recorder.title.isEmpty { Text(recorder.title).font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary) }
            if recorder.phase == .recording { MeetingVoiceControls(agent: recorder.agent) }
            if let detail { Text(detail).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary) }
            if recorder.isRecording && recorder.captureID != nil {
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
        case .paused: return "Paused"
        case .interrupted: return "Recording interrupted"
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

private struct RecordingTime: View {
    let recorder: MeetingRecorder

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { tick in
            Text(MeetingAudioBar.clock(recorder.elapsed(at: tick.date)))
        }
    }
}

struct MeetingStart: View {
    let api: ParleyAPI
    let start: () -> Void
    @State private var showingOptions = false
    @AppStorage("parley.videoMeeting") private var video = false

    var body: some View {
        HStack(spacing: 0) {
            Button(action: start) {
                Label(video ? "Record a video meeting" : "Record a meeting",
                      systemImage: video ? "video.fill" : "record.circle")
                    .padding(.horizontal, Theme.Space.md).frame(minHeight: 52)
            }
            Divider().frame(height: 24)
            Button { showingOptions = true } label: {
                Image(systemName: "chevron.down").frame(width: 48, height: 52).contentShape(Rectangle())
            }
            .accessibilityLabel("Meeting options")
            // VERIFY-COMPILE: Check compact popover sizing and switch interaction on iPhone.
            .popover(isPresented: $showingOptions) {
                MeetingStartOptions(api: api)
                    .padding(10)
                    .frame(idealWidth: 320, maxWidth: 320)
                    .presentationCompactAdaptation(.popover)
            }
        }
        .buttonStyle(.plain)
        .font(Theme.Fonts.body.weight(.semibold)).foregroundStyle(Theme.Colors.accent)
        .background(Theme.Colors.accentSoft, in: Capsule())
        .overlay(Capsule().strokeBorder(Theme.Colors.accent, lineWidth: 1.5).allowsHitTesting(false))
    }
}

struct MeetingStartOptions: View {
    let api: ParleyAPI
    @Environment(CallSession.self) private var call
    @AppStorage(MeetingVoicePolicy.joinKey) private var invite = false
    @AppStorage("parley.videoMeeting") private var video = false
    private var agent: MeetingAgent { MeetingRecorder.shared.agent }

    var body: some View {
        MeetingStartFields(video: $video, available: MeetingVoicePolicy.available(in: call.styles),
                           invite: $invite, speakMode: Binding(get: { agent.speakMode },
                                                             set: { agent.setSpeakMode($0, using: api) }))
            .task { await agent.loadSpeakMode(api: api) }
    }
}

struct MeetingStartFields: View {
    @Binding var video: Bool
    let available: Bool
    @Binding var invite: Bool
    @Binding var speakMode: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Picker("Meeting format", selection: $video) {
                Text("Audio").tag(false)
                Text("Video").tag(true)
            }.pickerStyle(.segmented)
            if available {
                VoiceOptionSwitch(title: "Include " + agentRoleLabel().lowercased(), icon: "person.badge.plus", isOn: $invite)
                if invite {
                    Text(agentRoleLabel() + " speaks").font(.caption).foregroundStyle(Theme.Colors.text)
                    Picker(agentRoleLabel() + " speaks", selection: $speakMode) {
                        Text("When addressed").tag("addressed")
                        Text("Freely").tag("free")
                    }.pickerStyle(.segmented)
                }
            }
        }
        .font(.subheadline).foregroundStyle(Theme.Colors.text)
    }
}

struct RecordingPill: View {
    let recorder: MeetingRecorder
    let open: () -> Void
    let read: (ShelfDoc) -> Void
    @Environment(DocShelfStore.self) private var docs

    private var status: String {
        switch recorder.phase {
        case .idle: return ""
        case .starting: return "Starting…"
        case .finishing: return "Sending audio…"
        case .paused: return "Paused"
        case .interrupted: return "Mic interrupted"
        case .recording: return "Recording"
        }
    }

    var body: some View {
        if recorder.isBusy {
            VStack(spacing: 0) {
                HStack {
                    Button(action: open) {
                        HStack(spacing: 5) {
                            Circle().fill(recorder.phase == .recording ? Theme.Colors.danger : Color.orange)
                                .frame(width: 8, height: 8)
                            Text(status)
                            if recorder.startedAt != nil, recorder.isRecording {
                                RecordingTime(recorder: recorder).monospacedDigit().fixedSize()
                            }
                            Image(systemName: "chevron.down")
                        }
                        .frame(minHeight: 32)
                    }
                    if let id = recorder.captureID, recorder.isRecording {
                        Spacer()
                        let doc = docs.meetingDocs[id]
                        Button {
                            read(doc ?? ShelfDoc(id: "meeting-" + id, title: recorder.title, format: "markdown",
                                                 source: "capture", captureId: id, chatId: recorder.chatID, updatedAt: 0))
                        } label: {
                            Text(recorder.offline ? "Transcript offline" : doc == nil ? "Awaiting transcript" : "Live transcript")
                                .foregroundStyle(Theme.Colors.accent).frame(minHeight: 32)
                        }
                    }
                }
                .font(Theme.Fonts.caption.weight(.semibold))
                if recorder.captureID != nil && recorder.isRecording {
                    HStack(spacing: 0) {
                        control("Flag", "flag.fill") { Task { await recorder.flag() } }
                            .disabled(recorder.phase != .recording)
                        let paused = recorder.phase == .paused
                        control(paused ? "Resume" : "Pause", paused ? "play.fill" : "pause.fill") {
                            Task { await recorder.togglePause() }
                        }
                        .disabled(recorder.changingPause || recorder.phase == .interrupted)
                        control(recorder.camera.busy ? "Turn camera off" : "Turn camera on",
                                recorder.camera.busy ? "video.slash.fill" : "video.fill") { recorder.toggleCamera() }
                            .disabled(recorder.phase != .recording || recorder.changingPause)
                        control("Pocket lock", "lock.fill") { recorder.locked = true }
                        control("Stop recording", "stop.fill") { Task { await recorder.stop() } }
                            .foregroundStyle(Theme.Colors.danger)
                    }
                    if recorder.phase == .recording {
                        MeetingVoiceControls(agent: recorder.agent)
                            .disabled(recorder.changingPause)
                    }
                    if let flag = recorder.flagStatus { Text(flag).font(.caption) }
                }
            }
            .buttonStyle(.plain)
            .padding(.horizontal, Theme.Space.md)
            // Full width in every phase: with only the status button in the row ("Sending audio…") the bar
            // shrank to the text and showed as a grey box under the notch.
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.Colors.surfaceRaised)
        }
    }

    private func control(_ label: String, _ symbol: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
        }
        .accessibilityLabel(label)
    }
}

struct PocketLock: View {
    let unlock: () -> Void

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            Label("Swipe up to unlock", systemImage: "lock.fill").foregroundStyle(.white)
        }
        .interactiveDismissDisabled()
        .gesture(DragGesture().onEnded { if $0.translation.height < -90 { unlock() } })
        .accessibilityAction(named: "Unlock") { unlock() }
    }
}

struct MeetingDetail: View {
    let api: ParleyAPI
    let capture: Capture
    let openChat: (String, String) -> Void
    @Environment(DocShelfStore.self) private var docs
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
                             meeting: (capture.id, api, capture.durationMs.map { $0 / 1000 }), meta: meta, liveMeeting: capture.isLive)
            } else if loaded {
                ContentUnavailableView(capture.isLive ? "Still recording" : "No transcript yet", systemImage: "waveform",
                                       description: Text(capture.isLive ? "Waiting for the first transcribed audio." : "It may still be transcribing. Pull down on the list to check again."))
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Theme.Colors.bg)
        .documentChrome(title: capture.title, kind: .meeting, shareText: transcript,
                        openChat: capture.linkedChat.map { chat in { DocOpener.shared.showInChat(chat, key: capture.artifactID, title: capture.title) } },
                        meeting: (capture.id, api))
        .meetingUpdates(capture.id, title: capture.title, api: api, store: docs) { update in
            if let update { transcript = update.content }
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
            Text("Audio continues with the phone locked. The transcript updates as audio arrives. Video saves one photo per second while the app is in front.")
                .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
        }
        .padding(Theme.Space.xl)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Theme.Colors.bg)
        .presentationDetents([.medium, .large])
        .onChange(of: recorder.phase) { _, phase in if phase == .idle { dismiss() } }
        .confirmationDialog("Discard this recording?", isPresented: $confirmDiscard, titleVisibility: .visible) {
            Button("Discard recording", role: .destructive) { Task { await recorder.discard() } }
        } message: { Text("This moves the recording to Recently Deleted.") }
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
        .onReceive(NotificationCenter.default.publisher(for: .meetingDeleted)) { event in
            captures?.removeAll { $0.id == (event.object as? String) }
        }
        .task(id: expanded) {
            guard expanded else { return }
            if let fresh = try? await api.captures() { captures = fresh } else if captures == nil { captures = [] }
        }
        .onChange(of: query) { _, _ in shown = 20 }
    }
}

private struct MeetingVoiceControls: View {
    let agent: MeetingAgent

    var body: some View {
        let name = agentRoleLabel()
        let role = name.lowercased()
        if let failure = agent.failure {
            Text(failure)
                .font(Theme.Fonts.caption)
                .foregroundStyle(Theme.Colors.textSecondary)
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        if agent.available {
            HStack {
                if agent.invited {
                    if !agent.connected {
                        Text("\(name) connecting…")
                    } else if !agent.audible {
                        Text("\(name) · Listening only on this output")
                    } else {
                        Button { agent.toggleMute() } label: {
                            Label(agent.muted ? "Unmute \(role)" : "Mute \(role)",
                                  systemImage: agent.muted ? "speaker.slash.fill" : agent.speaking ? "waveform" : "speaker.wave.2")
                                .foregroundStyle(agent.speaking ? Theme.Colors.accent : Theme.Colors.text)
                                .frame(minHeight: 44)
                        }
                        .accessibilityValue(agent.speaking ? "Speaking" : "")
                        // VERIFY-COMPILE: Check menu label compression on narrow screens.
                        Menu {
                            Picker("Agent speaks", selection: Binding(get: { agent.speakMode }, set: { agent.setSpeakMode($0) })) {
                                Text("When addressed").tag("addressed")
                                Text("Freely").tag("free")
                            }
                        } label: {
                            VStack {
                                Text("Agent speaks")
                                Text(agent.speakMode == "free" ? "Freely" : "When addressed")
                            }.frame(minHeight: 44)
                        }
                    }
                    Spacer()
                    Button("Remove \(role)") { agent.remove() }.frame(minHeight: 44)
                } else {
                    Button("Include \(role)", systemImage: "person.badge.plus") { agent.invite() }
                        .frame(minHeight: 44)
                }
            }
            .font(Theme.Fonts.caption.weight(.semibold))
            .buttonStyle(.plain)
        }
    }
}
