import Foundation
import SwiftUI

/// A single owner for the preview layer on each visible screen. A video
/// meeting without an agent keeps its camera-only self-view.
struct PresenceOverlay: View {
    let call: CallSession
    private var recorder: MeetingRecorder { MeetingRecorder.shared }

    var body: some View {
        if recorder.isRecording {
            if recorder.agent.invited || recorder.agent.failure != nil {
                AgentPresence(state: recorder.agent.presence, camera: recorder.camera,
                              recording: recorder.phase == .recording, cameraEnabled: recorder.phase == .recording,
                              toggleCamera: recorder.toggleCamera)
            } else if recorder.camera.active {
                CallSelfView(camera: recorder.camera)
            }
        } else if call.realtimeActive || call.failedRealtime {
            AgentPresence(state: call.presence, camera: call.camera,
                          recording: call.realtimeActive && call.phase != .connecting && call.live.recordingAudio,
                          cameraEnabled: call.camera.send != nil, toggleCamera: call.camera.toggle,
                          offRecord: call.live.save == .off,
                          micLevel: call.micLevel, agentLevel: call.agentLevel)
        }
    }
}

struct AgentPresence: View {
    let state: AgentPresenceState
    let camera: LiveCamera
    let recording: Bool
    let cameraEnabled: Bool
    let toggleCamera: () -> Void
    var offRecord = false
    var micLevel: Double? = nil
    var agentLevel: Double? = nil

    @AppStorage("parley.selfViewCorner") private var corner = SelfViewArea.Corner.topRight
    @AppStorage("parley.presenceCollapsed") private var collapsed = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState private var drag = CGSize.zero

    #if DEBUG
    var galleryCollapsed: Bool?
    #endif

    private var tint: Color {
        switch state {
        case .connecting: return Theme.Colors.textSecondary
        case .listening: return Theme.Colors.accent
        case .speaking: return Theme.Colors.success
        case .working: return Color(light: 0x6B4FA0FF, dark: 0xB79BE0FF)   // quiet violet: thinking, not alarm
        case .muted: return Theme.Colors.textSecondary
        case .reconnecting: return Theme.Colors.warning
        case .failed: return Theme.Colors.danger
        }
    }

    var body: some View {
        GeometryReader { geometry in
            #if DEBUG
            let minimized = galleryCollapsed ?? collapsed
            let placement = galleryCollapsed == nil ? corner : SelfViewArea.Corner.topRight
            #else
            let minimized = collapsed
            let placement = corner
            #endif
            let area = SelfViewArea(viewport: geometry.size, minimized: minimized, card: CGSize(width: 180, height: 140))
            let anchor = area.position(placement)
            let point = area.clamp(CGPoint(x: anchor.x + drag.width, y: anchor.y + drag.height))
            let compact = area.size.width < 180
            let shape = RoundedRectangle(cornerRadius: compact ? area.size.width / 2 : 18)
            if area.size.width > 0 {
                Button {
                    withAnimation(reduceMotion ? nil : .snappy) { collapsed = !compact }
                } label: {
                    ZStack {
                        Theme.Colors.surface
                        if let video = camera.preview {
                            CameraPreview(video: video, mirrored: camera.front).allowsHitTesting(false)
                        } else if compact, (state == .listening && micLevel != nil) || (state == .speaking && agentLevel != nil) {
                            // Keep the filled waveform glyph, drawing its five
                            // strokes separately so each can change height.
                            Image(systemName: "circle.fill").resizable().scaledToFit()
                                .foregroundStyle(tint)
                                .overlay { waveform(compact: true).scaleEffect(area.size.width / 56) }
                        } else if compact {
                            Image(systemName: "waveform.circle.fill").resizable().scaledToFit()
                                .symbolRenderingMode(.palette).foregroundStyle(Theme.Colors.surface, tint)
                        } else {
                            waveform(compact: false).padding(.bottom, 44)
                        }
                    }
                    .frame(width: area.size.width, height: area.size.height)
                    .clipShape(shape)
                    .overlay(shape.strokeBorder(tint, lineWidth: 2))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(state.label + (offRecord ? ", Off the record" : "") + (recording ? ", recording audio" : "") + (camera.active ? ", camera on" : ""))
                .accessibilityHint(compact ? "Expand" : "Collapse")
                .overlay(alignment: .bottom) {
                    if !compact { controls }
                }
                .overlay(alignment: .topTrailing) {
                    if offRecord {
                        if compact {
                            mark("lock.fill").allowsHitTesting(false)
                        } else {
                            Label("Off the record", systemImage: "lock.fill")
                                .font(.caption2.weight(.semibold)).foregroundStyle(.primary)
                                .fixedSize().padding(5).background(.regularMaterial, in: Capsule())
                                .padding(4).allowsHitTesting(false)
                        }
                    } else if recording {
                        Circle().fill(Color.red).frame(width: 10, height: 10)
                            .overlay(Circle().stroke(Color.white, lineWidth: 1.5))
                            .padding(compact ? 3 : 9).allowsHitTesting(false)
                    }
                }
                .overlay(alignment: .topLeading) { badge.allowsHitTesting(false) }
                .shadow(color: .black.opacity(0.22), radius: 6, y: 2)
                // VERIFY-COMPILE: Check drag precedence over the preview and control buttons on iPhone.
                .highPriorityGesture(DragGesture(minimumDistance: 8, coordinateSpace: .global)
                    .updating($drag) { value, offset, _ in offset = value.translation }
                    .onEnded { value in
                        let drop = CGPoint(x: anchor.x + value.translation.width, y: anchor.y + value.translation.height)
                        withAnimation(reduceMotion ? nil : .snappy) { corner = area.nearest(area.clamp(drop)) }
                    })
                .offset(x: point.x, y: point.y)
            }
        }
    }

    @ViewBuilder private var badge: some View {
        switch state {
        case .connecting: mark("ellipsis")
        case .working: mark("hourglass")
        case .muted: mark(camera.meeting ? "speaker.slash.fill" : "mic.slash.fill")
        case .reconnecting: mark("wifi.exclamationmark")
        case .failed: mark("exclamationmark.triangle.fill")
        default: EmptyView()
        }
    }

    private func mark(_ symbol: String) -> some View {
        Image(systemName: symbol).font(.caption2.bold()).foregroundStyle(tint)
            .frame(width: 22, height: 22).background(Theme.Colors.surface, in: Circle())
            .accessibilityHidden(true)
    }

    private func waveform(compact: Bool) -> some View {
        #if DEBUG
        let still = galleryCollapsed != nil || reduceMotion || state == .muted || state == .failed
        #else
        let still = reduceMotion || state == .muted || state == .failed
        #endif
        // VERIFY-COMPILE: Check the paused animation schedule with Reduce Motion on device.
        return TimelineView(.animation(minimumInterval: 1.0 / 20, paused: still)) { tick in
            let time = still ? 0.0 : tick.date.timeIntervalSinceReferenceDate
            let heights = PresenceWaveform.heights(state: state, micLevel: micLevel, agentLevel: agentLevel,
                                                    reducedMotion: reduceMotion, count: compact ? 5 : 11, time: time)
            HStack(spacing: compact ? 3 : 5) {
                ForEach(heights.indices, id: \.self) { index in
                    Capsule().fill(compact ? Theme.Colors.surface : tint)
                        .frame(width: compact ? 3 : 5, height: CGFloat(heights[index]) * (compact ? 0.55 : 1))
                }
            }
            .fixedSize()
        }
    }

    private var controls: some View {
        VStack(spacing: 0) {
            if camera.active {
                TimelineView(.periodic(from: .now, by: 1)) { tick in
                    if camera.paused || camera.meeting || tick.date.timeIntervalSince(camera.lastSent) <= 2.5 {
                        Text(camera.paused ? "Camera paused" : (camera.meeting ? "Meeting · 1/s" : "Voice sees · 1/s"))
                            .font(.caption2.bold()).foregroundStyle(.white)
                            .padding(4).background(.black.opacity(0.65), in: Capsule())
                            .allowsHitTesting(false)
                    }
                }
            }
            HStack(spacing: 6) {
                control(camera.busy ? "video.slash.fill" : "video.fill",
                        camera.busy ? "Camera off" : "Camera on", toggleCamera)
                    .disabled(!cameraEnabled)
                if camera.active && camera.canSwitch && !camera.paused {
                    control("camera.rotate.fill", "Switch camera") { camera.start(front: !camera.front) }
                }
            }
        }
        .padding(.bottom, 3)
    }

    private func control(_ symbol: String, _ label: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.footnote.bold()).foregroundStyle(.white)
                .frame(width: 34, height: 34).background(.black.opacity(0.6), in: Circle()).frame(width: 44, height: 44)
        }.buttonStyle(.plain).accessibilityLabel(label)
    }
}
