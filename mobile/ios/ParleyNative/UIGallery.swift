#if DEBUG
import SwiftUI

/// Launch with -uiGallery <name>. No AppShell, draft lifecycle or media services.
struct UIGallery: View {
    let name: String

    static var requested: UIGallery? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-uiGallery"),
              let name = arguments.dropFirst(index + 1).first else { return nil }
        return UIGallery(name: name)
    }

    var body: some View {
        ZStack {
            Theme.Colors.bg.ignoresSafeArea()
            switch name {
            case "presence": presenceGrid
            case "call":
                VStack(spacing: Theme.Space.lg) {
                    presence(.listening, collapsed: false)
                    composer(listening: true)
                    composer(listening: false)
                }
                .padding(.bottom, Theme.Space.sm)
            case "callmenu":
                GalleryMenu(meeting: false)
            case "meetingstart":
                GalleryMenu(meeting: true)
            case "deletechat":
                VStack(alignment: .leading, spacing: Theme.Space.xl) {
                    ForEach([0, 1, 3], id: \.self) { count in
                        Text(deleteChatMessage(meetingCount: count))
                    }
                }.padding(Theme.Space.xl)
            default: Text("Unknown gallery: \(name)")
            }
        }
        .allowsHitTesting(name == "callmenu" || name == "meetingstart")
    }

    private func composer(listening: Bool) -> some View {
        let call = CallSession.gallery(listening: listening)
        return ComposerRow(call: call, files: .constant([]), text: .constant(""), focused: .constant(false),
                           quoteInsertion: .constant(nil), caret: nil, wraps: .constant(false),
                           placeholder: "Message Parley", dictating: false, expanded: false,
                           menu: { Button("Files") {} }, trailingButtons: {
            ComposerVoiceButtons(call: call, recording: false, showCallButton: true, dictate: {}, start: {})
        }) { EmptyView() }
        .padding(.horizontal, Theme.Space.md)
    }

    private func presence(_ state: AgentPresenceState, collapsed: Bool, recording: Bool = false) -> some View {
        AgentPresence(state: state, camera: LiveCamera(), recording: recording, cameraEnabled: true,
                      toggleCamera: {}, lock: {}, galleryCollapsed: collapsed)
    }

    private var presenceGrid: some View {
        let states: [AgentPresenceState] = [.connecting, .listening, .speaking, .working, .muted, .reconnecting, .failed]
        return GeometryReader { geometry in
            // Give SelfViewArea its native sizes plus 12pt margins before scaling the pair to fit.
            let height = geometry.size.height / CGFloat(states.count)
            let scale = min(1, height / 164, max(0, geometry.size.width - 126) / 284)
            VStack(spacing: 0) {
                ForEach(states.indices, id: \.self) { index in
                    let state = states[index]
                    HStack(spacing: 0) {
                        Text(state.label).font(.caption).frame(width: 110, alignment: .leading)
                        HStack(spacing: 0) {
                            presence(state, collapsed: true).frame(width: 80, height: 80)
                            presence(state, collapsed: false, recording: state == .listening)
                                .frame(width: 204, height: 164)
                        }
                        .scaleEffect(scale)
                        .frame(width: 284 * scale, height: height)
                    }
                }
            }.frame(maxWidth: .infinity)
        }
    }
}

private struct GalleryMenu: View {
    let meeting: Bool
    @State private var camera = false
    @State private var invite = true
    @State private var speakMode = "addressed"
    @State private var selection = CallStyle.realtime
    @State private var privacy = false
    @State private var replies = true
    @State private var sensitivity = 50

    var body: some View {
        Menu {
            if meeting {
                MeetingStartFields(video: $camera, available: true, invite: $invite, speakMode: $speakMode)
                Divider()
                Button("Start", systemImage: "record.circle") {}
            } else {
                CallMenuFields(advanced: true, styles: CallStyle.allCases, selection: $selection,
                               camera: $camera, privacy: $privacy, replies: $replies,
                               sensitivity: $sensitivity, transcription: true)
            }
        } label: {
            Label(meeting ? "Meeting options" : "Call options", systemImage: "chevron.down")
                .padding().background(Theme.Colors.surface, in: Capsule())
        }
    }
}
#endif
