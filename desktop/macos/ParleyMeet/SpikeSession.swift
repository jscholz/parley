import AVFoundation
import AppKit
import CoreAudio
import Foundation

/// Stage 1 of the Mac companion: prove that this Mac can capture the microphone and the computer's audio
/// as two separately timestamped tracks, survive a permission refusal and a device change, and produce a
/// stereo file in the shape Parley's capture API accepts. Nothing leaves this Mac: no network at all.
final class SpikeSession: ObservableObject {
    @Published var recording = false
    @Published var exporting = false
    @Published var status = "Idle"
    @Published var micLevel: Float = 0
    @Published var systemLevel: Float = 0
    @Published var micState = "not started"
    @Published var systemState = "not started"
    @Published var micUsers: [MicUser] = []
    @Published var log: [String] = []
    @Published var runFolder: URL?
    @Published var result: String = ""
    @Published var voiceProcessing = false
    @Published var elapsed: TimeInterval = 0

    private let tap = SystemAudioTap()
    private let mic = MicCapture()
    private var micTrack: Track?
    private var systemTrack: Track?
    private var diagnostics: FileHandle?
    private var timer: Timer?
    private var slowTick = 0
    private var startedAt = Date()
    private var removers: [() -> Void] = []
    private var say: Process?
    private var warnedSilent = false
    private var warnedStalled: Set<String> = []
    private let control = DispatchQueue(label: "parley.meet.control")

    init() {
        timer = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in self?.tick() }
        micUsers = MicUser.current()
    }

    // MARK: - Start / stop

    func start() {
        guard !recording, !exporting else { return }
        AVCaptureDevice.requestAccess(for: .audio) { granted in
            DispatchQueue.main.async { self.begin(micGranted: granted) }
        }
    }

    private func begin(micGranted: Bool) {
        let stamp = ISO8601DateFormatter().string(from: Date()).replacingOccurrences(of: ":", with: "-")
        let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("ParleyMeet/spike/\(stamp)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let path = folder.appendingPathComponent("diagnostics.jsonl")
            FileManager.default.createFile(atPath: path.path, contents: nil)
            diagnostics = try FileHandle(forWritingTo: path)
        } catch {
            status = "Could not create the run folder: \(error.localizedDescription)"
            return
        }
        runFolder = folder
        result = ""
        log = []
        warnedSilent = false
        warnedStalled = []
        startedAt = Date()
        micTrack = Track(name: "mic", folder: folder)
        systemTrack = Track(name: "system", folder: folder)

        let os = ProcessInfo.processInfo.operatingSystemVersionString
        note("start", ["os": os, "voice_processing": voiceProcessing, "mic_permission": micGranted ? "granted" : "denied"])

        startSystem(reason: "start")
        if micGranted {
            startMic(reason: "start")
        } else {
            micState = "permission denied — System Settings › Privacy & Security › Microphone"
            note("mic_denied", [:])
        }

        removers = [
            CA.observe(kAudioHardwarePropertyDefaultOutputDevice, queue: .main) { [weak self] in
                guard let self, self.recording else { return }
                self.note("default_output_changed", ["device": (try? CA.deviceName(CA.defaultOutputDevice())) ?? "?"])
                self.startSystem(reason: "output device changed")
            },
            CA.observe(kAudioHardwarePropertyDefaultInputDevice, queue: .main) { [weak self] in
                guard let self, self.recording, micGranted else { return }
                self.note("default_input_changed", ["device": (try? CA.deviceName(CA.defaultInputDevice())) ?? "?"])
                self.startMic(reason: "input device changed")
            },
        ]
        recording = true
        status = "Recording"
    }

    private func startSystem(reason: String) {
        guard let track = systemTrack else { return }
        do {
            // Close the old part first: blocks in a new format must never reach a file opened in the old one.
            track.close()
            try tap.start { [weak track] buffer, host in track?.write(buffer, hostTime: host) }
            guard let format = tap.format else { return }
            let file = try track.open(format: format, device: tap.outputDeviceName)
            systemState = "capturing (output: \(tap.outputDeviceName))"
            note("system_part", ["reason": reason, "file": file, "format": describe(format), "output_device": tap.outputDeviceName])
        } catch {
            tap.stop()
            track.close()
            systemState = "failed: \(error)"
            note("system_failed", ["reason": reason, "error": "\(error)"])
        }
    }

    private func startMic(reason: String) {
        guard let track = micTrack else { return }
        do {
            track.close()
            try mic.start(voiceProcessing: voiceProcessing, handler: { [weak track] buffer, host in
                track?.write(buffer, hostTime: host)
            }, onConfigurationChange: { [weak self] in
                guard let self, self.recording else { return }
                self.note("mic_configuration_changed", [:])
                self.startMic(reason: "engine configuration changed")
            })
            guard let format = mic.format else { return }
            let device = (try? CA.deviceName(CA.defaultInputDevice())) ?? "?"
            // The engine is already delivering; the first blocks before open() are dropped, and the part's
            // own first-frame stamp keeps the timeline honest.
            let file = try track.open(format: format, device: device)
            micState = "capturing (input: \(device)\(mic.voiceProcessing ? ", echo cancelling" : ""))"
            note("mic_part", ["reason": reason, "file": file, "format": describe(format), "input_device": device,
                              "voice_processing": mic.voiceProcessing])
        } catch {
            mic.stop()
            track.close()
            micState = "failed: \(error)"
            note("mic_failed", ["reason": reason, "error": "\(error)"])
        }
    }

    func stop() {
        guard recording else { return }
        recording = false
        removers.forEach { $0() }
        removers = []
        say?.terminate()
        mic.stop()
        tap.stop()
        micTrack?.close()
        systemTrack?.close()
        micState = "stopped"
        systemState = "stopped"
        micLevel = 0
        systemLevel = 0
        guard let folder = runFolder, let micParts = micTrack?.parts, let systemParts = systemTrack?.parts else { return }
        note("stop", ["mic_parts": encode(micParts), "system_parts": encode(systemParts)])
        exporting = true
        status = "Writing the stereo file…"
        control.async {
            var summary: [String: Any] = ["mic_parts": self.encode(micParts), "system_parts": self.encode(systemParts)]
            var text: String
            do {
                let r = try StereoExport.run(folder: folder, mic: micParts, system: systemParts)
                summary["export"] = self.encode(r)
                text = String(format: "%.0f s captured. Mic level %.4f, computer level %.4f.\nComputer audio heard by the mic: correlation %.2f at %.0f ms (near 0 = none, above ~0.3 = clear echo).",
                              r.seconds, r.micRMS, r.systemRMS, r.bleedCorrelation, r.bleedLagMs)
                for (label, parts) in [("Mic", micParts), ("Computer", systemParts)] {
                    let frames = parts.reduce(0) { $0 + $1.frames }
                    let gaps = parts.reduce(0) { $0 + $1.discontinuities }
                    let zero = !parts.isEmpty && parts.allSatisfy(\.allZero)
                    text += "\n\(label): \(parts.count) part(s), \(frames) frames, \(gaps) timing jump(s)\(zero ? ", ALL SILENT" : "")."
                }
            } catch {
                summary["export_error"] = "\(error)"
                text = "Export failed: \(error)"
            }
            if let data = try? JSONSerialization.data(withJSONObject: summary, options: [.prettyPrinted, .sortedKeys]) {
                try? data.write(to: folder.appendingPathComponent("summary.json"))
            }
            DispatchQueue.main.async {
                self.note("export", ["text": text])
                try? self.diagnostics?.close()
                self.diagnostics = nil
                self.result = text
                self.exporting = false
                self.status = "Done"
            }
        }
    }

    // MARK: - Test helpers

    /// A stand-in for the far side of a call: the system voice, played by a separate process.
    func playTestSpeech() {
        guard say == nil else { return }
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/say")
        process.arguments = ["-r", "165", "This is the remote side of a test call. The quick brown fox jumps over the lazy dog. Parley should hear this through the computer, not through the microphone. One, two, three, four, five, six, seven, eight, nine, ten."]
        process.terminationHandler = { [weak self] _ in
            DispatchQueue.main.async {
                self?.say = nil
                self?.note("test_speech_finished", [:])
            }
        }
        do {
            try process.run()
            say = process
            note("test_speech_started", [:])
        } catch {
            note("test_speech_failed", ["error": "\(error)"])
        }
    }

    func revealRunFolder() {
        if let runFolder { NSWorkspace.shared.activateFileViewerSelecting([runFolder]) }
    }

    // MARK: - Periodic work

    private func tick() {
        slowTick += 1
        if recording {
            elapsed = Date().timeIntervalSince(startedAt)
            micLevel = micTrack?.takeLevel() ?? 0
            systemLevel = systemTrack?.takeLevel() ?? 0
            // Liveness is about blocks arriving, not about an API saying "running".
            for (name, track) in [("mic", micTrack), ("system", systemTrack)] {
                guard let track, let idle = track.secondsSinceLastBuffer() else { continue }
                if idle > 3, !warnedStalled.contains(name) {
                    warnedStalled.insert(name)
                    note("no_callbacks", ["source": name, "seconds": idle])
                } else if idle < 1, warnedStalled.remove(name) != nil {
                    note("callbacks_resumed", ["source": name])
                }
            }
            if say != nil, !warnedSilent, let track = systemTrack, track.hasReceivedAudio, track.currentPartIsAllZero, elapsed > 3 {
                warnedSilent = true
                systemState = "capturing, but silent while test speech plays — likely permission refused (System Settings › Privacy & Security › Screen & System Audio Recording)"
                note("system_silent_during_test_speech", [:])
            }
        }
        if slowTick % 8 == 0 {
            let users = MicUser.current()
            if users != micUsers {
                micUsers = users
                if recording { note("mic_users", ["apps": users.map(\.bundleID)]) }
            }
        }
    }

    // MARK: - Diagnostics

    private func note(_ event: String, _ fields: [String: Any]) {
        var record = fields
        record["event"] = event
        record["wall"] = ISO8601DateFormatter().string(from: Date())
        record["host"] = CA.nowHostSeconds()
        if let data = try? JSONSerialization.data(withJSONObject: record, options: [.sortedKeys]) {
            diagnostics?.write(data)
            diagnostics?.write(Data([0x0a]))
        }
        let detail = fields.filter { !($0.value is [Any]) && !($0.value is [String: Any]) || $0.key == "apps" }
            .map { "\($0.key)=\($0.value)" }.sorted().joined(separator: " ")
        let line = String(format: "%6.1fs  %@  %@", Date().timeIntervalSince(startedAt), event, detail)
        log.append(line)
        if log.count > 200 { log.removeFirst(log.count - 200) }
    }

    private func describe(_ format: AVAudioFormat) -> String {
        "\(Int(format.sampleRate)) Hz, \(format.channelCount) ch, \(format.commonFormat == .pcmFormatFloat32 ? "float32" : "format \(format.commonFormat.rawValue)"), \(format.isInterleaved ? "interleaved" : "planar")"
    }

    private func encode<T: Encodable>(_ value: T) -> Any {
        (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(value))) ?? "unencodable"
    }
}
