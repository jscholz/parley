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
            case "header":
                NavigationStack {
                    Theme.Colors.bg
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .topBarTrailing) {
                                ChatHeaderButtons(onPins: {}, onNew: {})
                            }
                        }
                }
            case "presence": presenceGrid
            case "call":
                VStack(spacing: Theme.Space.lg) {
                    presence(.listening, collapsed: false)
                    composer(listening: true)
                    composer(listening: true, muted: true)
                    composer(listening: false)
                }
                .padding(.bottom, Theme.Space.sm)
            case "callmenu", "callmenu-expanded", "callmenu-advanced",
                 "meetingstart", "meetingstart-expanded", "meetingstart-camera":
                GalleryMenu(name: name)
            case "deletechat":
                VStack(alignment: .leading, spacing: Theme.Space.xl) {
                    ForEach([0, 1, 3], id: \.self) { count in
                        Text(deleteChatMessage(meetingCount: count))
                    }
                }.padding(Theme.Space.xl)
            default: Text("Unknown gallery: \(name)")
            }
        }
        .allowsHitTesting(name.hasPrefix("callmenu") || name.hasPrefix("meetingstart"))
    }

    private func composer(listening: Bool, muted: Bool = false) -> some View {
        let call = CallSession.gallery(listening: listening, muted: muted)
        return ComposerRow(files: .constant([]), text: .constant(""), focused: .constant(false),
                           quoteInsertion: .constant(nil), caret: nil, wraps: .constant(false),
                           placeholder: "Message Parley", dictating: false, expanded: false,
                           menu: { Button("Files") {} }, trailingButtons: {
            ComposerVoiceButtons(call: call, recording: false, showCallButton: true, dictate: {}, start: {})
        }) { EmptyView() }
        .padding(.horizontal, Theme.Space.md)
    }

    private func presence(_ state: AgentPresenceState, collapsed: Bool, recording: Bool = false, micLevel: Double = 0) -> some View {
        AgentPresence(state: state, camera: LiveCamera(), recording: recording, cameraEnabled: true,
                      toggleCamera: {}, micLevel: micLevel, agentLevel: 0.85, galleryCollapsed: collapsed)
    }

    private var presenceGrid: some View {
        let states: [(AgentPresenceState, Double)] = [
            (.connecting, 0), (.listening, 0), (.listening, 0.9), (.speaking, 0),
            (.working, 0), (.muted, 0), (.reconnecting, 0), (.failed, 0)
        ]
        return GeometryReader { geometry in
            // Give SelfViewArea its native sizes plus 12pt margins before scaling the pair to fit.
            let height = geometry.size.height / CGFloat(states.count)
            let scale = min(1, height / 164, max(0, geometry.size.width - 126) / 284)
            VStack(spacing: 0) {
                ForEach(states.indices, id: \.self) { index in
                    let (state, level) = states[index]
                    HStack(spacing: 0) {
                        Text(level > 0 ? "Listening, user speaking" : state.label).font(.caption).frame(width: 110, alignment: .leading)
                        HStack(spacing: 0) {
                            presence(state, collapsed: true, micLevel: level).frame(width: 80, height: 80)
                            presence(state, collapsed: false, recording: state == .listening, micLevel: level)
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
    let name: String
    @State private var camera: Bool
    @State private var invite: Bool
    @State private var speakMode = "addressed"
    @State private var selection: CallStyle
    @State private var privacy = false
    @State private var replies = true
    @State private var sensitivity = 50

    init(name: String) {
        self.name = name
        _camera = State(initialValue: name == "meetingstart-camera")
        _invite = State(initialValue: name != "meetingstart-camera")
        _selection = State(initialValue: name == "callmenu-advanced" ? .turnBased : .realtime)
    }

    var body: some View {
        ScrollView {
            MenuPanel {
                if name.hasPrefix("meetingstart") {
                    MeetingStartFields(video: $camera, available: true, invite: $invite, speakMode: $speakMode,
                                       initiallyExpanded: name == "meetingstart-expanded")
                    MeetingStartAction {}
                } else {
                    CallMenuFields(advanced: name != "callmenu", styles: CallStyle.allCases, selection: $selection,
                                   camera: $camera, privacy: $privacy, replies: $replies,
                                   sensitivity: $sensitivity, transcription: true,
                                   initiallyExpanded: name == "callmenu-expanded")
                }
            }
            .frame(maxWidth: 340)
            .padding()
        }
    }
}
#endif
