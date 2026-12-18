import SwiftUI

@main
struct ParleyMeetApp: App {
    @StateObject private var session = SpikeSession()

    var body: some Scene {
        WindowGroup("Parley Meet — capture spike") {
            SpikeView(session: session)
                .frame(minWidth: 620, minHeight: 620)
        }
    }
}

struct SpikeView: View {
    @ObservedObject var session: SpikeSession

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                Button(session.recording ? "Stop" : "Start capture") {
                    session.recording ? session.stop() : session.start()
                }
                .keyboardShortcut(.defaultAction)
                .disabled(session.exporting)
                Button("Play test speech") { session.playTestSpeech() }
                    .disabled(!session.recording)
                Toggle("Echo cancelling on the mic", isOn: $session.voiceProcessing)
                    .disabled(session.recording)
                Spacer()
                if session.recording {
                    Circle().fill(.red).frame(width: 10, height: 10)
                    Text(Duration.seconds(session.elapsed).formatted(.time(pattern: .minuteSecond))).monospacedDigit()
                }
            }
            Text(session.status).font(.headline)

            Meter(title: "Microphone", level: session.micLevel, state: session.micState)
            Meter(title: "Computer audio", level: session.systemLevel, state: session.systemState)

            VStack(alignment: .leading, spacing: 2) {
                Text("Apps using the microphone now").font(.subheadline).foregroundStyle(.secondary)
                Text(session.micUsers.isEmpty ? "none" : session.micUsers.map(\.bundleID).joined(separator: ", "))
            }

            if !session.result.isEmpty {
                Text(session.result).textSelection(.enabled)
                    .padding(8).frame(maxWidth: .infinity, alignment: .leading)
                    .background(.quaternary, in: RoundedRectangle(cornerRadius: 6))
            }
            if session.runFolder != nil {
                Button("Show files in Finder") { session.revealRunFolder() }
            }

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 1) {
                        ForEach(Array(session.log.enumerated()), id: \.offset) { index, line in
                            Text(line).font(.system(size: 11, design: .monospaced)).textSelection(.enabled).id(index)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .onChange(of: session.log.count) { _, count in proxy.scrollTo(count - 1, anchor: .bottom) }
            }
            .padding(6)
            .background(.quinary, in: RoundedRectangle(cornerRadius: 6))

            Text("Nothing leaves this Mac. Files stay in ~/Library/Application Support/ParleyMeet/spike.")
                .font(.footnote).foregroundStyle(.secondary)
        }
        .padding(16)
    }
}

private struct Meter: View {
    let title: String
    let level: Float
    let state: String

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack {
                Text(title).font(.subheadline.weight(.medium))
                Text(state).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
            }
            GeometryReader { geometry in
                ZStack(alignment: .leading) {
                    Capsule().fill(.quaternary)
                    Capsule().fill(.green).frame(width: geometry.size.width * fraction)
                }
            }
            .frame(height: 8)
        }
    }

    /// −60 dB … 0 dB mapped onto the bar.
    private var fraction: CGFloat {
        guard level > 0 else { return 0 }
        let db = 20 * log10(Double(level))
        return CGFloat(min(1, max(0, (db + 60) / 60)))
    }
}
