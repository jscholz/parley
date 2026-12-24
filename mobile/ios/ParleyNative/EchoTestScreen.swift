import AVFoundation
import Combine
import SwiftUI
import WebRTC

struct EchoTestScreen: View {
    let api: ParleyAPI
    @StateObject private var test = EchoTest()
    @Environment(\.scenePhase) private var phase

    var body: some View {
        List {
            Section {
                Text("Put the phone on a table at normal call volume. Disconnect headphones and Bluetooth audio. Stay quiet for about a minute.")
                Text("The server saves the test speech and microphone recordings for the last 10 runs. No transcription.")
                Button(test.running ? "Cancel" : "Run") {
                    if test.running { test.cancel() } else { test.start(api) }
                }
                if !test.status.isEmpty { Text(test.status) }
            }
            if !test.rows.isEmpty {
                Section("Microphone during speech") {
                    let volumes = Set(test.rows.values.compactMap { $0.device?.volume })
                    Text("Output volume " + volumes.sorted().map { String(format: "%.0f%%", $0 * 100) }.joined(separator: ", "))
                    if volumes.count > 1 { Text("Volume changed. Repeat before comparing levels.").foregroundStyle(.red) }
                    ForEach(EchoVariant.allCases, id: \.rawValue) { variant in
                        if let row = test.rows[variant.rawValue] {
                            VStack(alignment: .leading, spacing: 4) {
                                Text("\(variant.rawValue) · \(variant.title)").bold()
                                if let device = row.device {
                                    Text(device.mode + " · " + device.input + " → " + device.output)
                                    if let mic = device.activeMic { Text("Microphone mode " + mic) }
                                    if let ducking = device.ducking {
                                        Text("Includes system ducking (dB unknown) · " + ducking)
                                    }
                                }
                                Text(String(format: "Coherence %.3f · lag %.0f ms · %@", row.overall.coherence, row.delay_ms, row.lag_source))
                                Text(variant.comparison(row))
                                Text(String(format: "%.1f dBFS · %+.1f dB over noise", row.overall.level, row.overall.above_noise))
                                Text(String(format: "First 0.5 s %.1f → steady %.1f dBFS", row.first.level, row.steady.level))
                                if variant != .D, let first = row.first.erle, let steady = row.steady.erle {
                                    Text(String(format: "Reduction %.1f → %.1f dB", first, steady))
                                }
                            }.font(.subheadline).monospacedDigit()
                        }
                    }
                    Text("More negative dBFS means less sound came back. Reduction compares each part with the same part of D. Near the noise floor, room noise can mask the echo.").font(.caption)
                }
            }
        }
        .navigationTitle("Echo test")
        .onDisappear { test.cancel() }
        .onChange(of: phase) { _, value in if value == .background { test.cancel() } }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .receive(on: DispatchQueue.main)) { note in
            guard let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  type == AVAudioSession.InterruptionType.began.rawValue else { return }
            test.cancel()
        }
    }
}

private struct ProbeError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

@MainActor
private final class EchoTest: ObservableObject {
    @Published var status = ""
    @Published var rows: [String: EchoResult] = [:]
    @Published var running = false
    private var task: Task<Void, Never>?
    private var stopAudio: (() -> Void)?
    private let session = AVAudioSession.sharedInstance()

    func cancel() {
        task?.cancel()
        stop()
    }

    private func stop() {
        stopAudio?()
        stopAudio = nil
    }

    func start(_ api: ParleyAPI) {
        guard !running else { return }
        guard !MeetingAudio.shared.playing else {
            status = "Pause meeting playback first."
            return
        }
        if let reason = AudioOwner.shared.request(.diagnostic, by: self) {
            status = reason
            return
        }
        running = true
        rows = [:]
        status = "Preparing speech…"
        task = Task {
            let idle = UIApplication.shared.isIdleTimerDisabled
            UIApplication.shared.isIdleTimerDisabled = true
            defer {
                UIApplication.shared.isIdleTimerDisabled = idle
                stop()
                AudioOwner.shared.release(self)
                running = false
                task = nil
            }
            do {
                try await run(api)
                try Task.checkCancellation()
            } catch {
                status = Task.isCancelled ? "Cancelled" : error.localizedDescription
            }
        }
    }

    private func run(_ api: ParleyAPI) async throws {
        try Task.checkCancellation()
        guard await AVAudioApplication.requestRecordPermission() else { throw ProbeError("Allow microphone access in Settings.") }
        try Task.checkCancellation()
        let id = UUID().uuidString.lowercased().replacingOccurrences(of: "-", with: "")
        let settings = await api.audioSettings()
        try Task.checkCancellation()
        var step = "Generating test speech"
        let signal: Data
        do {
            let mp3 = try await api.speech(for: EchoSignal.paragraph, voice: settings?.voice ?? "aura-2-thalia-en")
            step = "Decoding test speech"
            signal = try ProbePCM.decode(mp3)
            try Task.checkCancellation()
            step = "Uploading the reference audio"
            _ = try await api.probe(id, "reference", data: signal)
        } catch ParleyAPI.APIError.badStatus(let code) {
            throw ProbeError("\(step) failed (HTTP \(code)).")
        } catch {
            throw ProbeError("\(step) failed — \(error.localizedDescription)")
        }
        try Task.checkCancellation()
        AudioSessionController.shared.noteCapture(active: true)
        var usedLocalAudio = false
        defer {
            // WebRTC deactivates itself. Only local capture needs a queued playback reset.
            AudioSessionController.shared.noteCapture(active: false)
            if usedLocalAudio { AudioSessionController.shared.endCapture() }
        }
        var failures = [String]()
        for variant in [EchoVariant.A, .B, .D, .C, .E] {
            try Task.checkCancellation()
            status = "\(variant.rawValue) · \(variant.title)…"
            let rtc = variant == .A || variant == .B
            var device: EchoDevice?
            do {
                if rtc {
                    device = try await call(api, id, variant)
                } else {
                    usedLocalAudio = true
                    let (data, info) = try await record(EchoSignal.local(signal), variant)
                    try Task.checkCancellation()
                    let result = try await api.probe(id, variant.rawValue, data: data)
                    guard result[variant.rawValue] != nil else { throw ProbeError("No reliable D alignment.") }
                    device = info
                }
            } catch ParleyAPI.APIError.badStatus(422) {
                failures.append("D · No reliable pilot. Local levels withheld.")
            } catch {
                failures.append(variant.rawValue + " · " + error.localizedDescription)
            }
            stop()
            if rtc {
                // Force the shared factory to release its VoIP unit between
                // calls. Restore the app's audio policy only after deactivation.
                let audio = RTCAudioSession.sharedInstance()
                let manual = audio.useManualAudio
                let enabled = audio.isAudioEnabled
                audio.useManualAudio = true
                audio.isAudioEnabled = false
                // An independent task still sleeps when the run was cancelled.
                let stopped = await Task { @MainActor in
                    for _ in 0..<30 {
                        try? await Task.sleep(nanoseconds: 100_000_000)
                        if !audio.isActive { return true }
                    }
                    return false
                }.value
                audio.isAudioEnabled = enabled
                audio.useManualAudio = manual
                _ = AudioOwner.shared.rtc(for: self)
                guard stopped else { throw ProbeError("WebRTC audio did not shut down.") }
            }
            try Task.checkCancellation()
            if let device {
                do {
                    let result = try await api.probe(id, "results", data: JSONEncoder().encode(device))
                    guard result[variant.rawValue]?.device == device else { throw ProbeError("Missing device details.") }
                    rows = result.filter { $0.value.device != nil }
                } catch {
                    failures.append(variant.rawValue + " · " + error.localizedDescription)
                }
            }
        }
        status = failures.isEmpty ? "Complete" : failures.joined(separator: "\n")
    }

    private func snapshot(_ variant: EchoVariant, format: AVAudioFormat? = nil, ducking: String? = nil) -> EchoDevice {
        func name(_ mode: AVCaptureDevice.MicrophoneMode) -> String {
            switch mode {
            case .standard: return "standard"
            case .voiceIsolation: return "voice isolation"
            case .wideSpectrum: return "wide spectrum"
            @unknown default: return "unknown"
            }
        }
        let rtc = variant == .A || variant == .B
        return EchoDevice(variant: variant.rawValue, mode: session.mode.rawValue,
                          input: session.currentRoute.inputs.first?.portType.rawValue ?? "none",
                          output: session.currentRoute.outputs.first?.portType.rawValue ?? "none",
                          ios: UIDevice.current.systemVersion, volume: session.outputVolume,
                          sampleRate: format?.sampleRate ?? session.sampleRate,
                          channels: format.map { Int($0.channelCount) } ?? session.inputNumberOfChannels,
                          activeMic: rtc ? name(AVCaptureDevice.activeMicrophoneMode) : nil,
                          preferredMic: rtc ? name(AVCaptureDevice.preferredMicrophoneMode) : nil,
                          ducking: ducking)
    }

    private func checkRoute(_ mode: AVAudioSession.Mode) throws {
        guard session.outputVolume > 0 else { throw ProbeError("Turn up the volume and run again.") }
        guard session.mode == mode, session.currentRoute.outputs.first?.portType == .builtInSpeaker,
              session.currentRoute.inputs.first?.portType == .builtInMic else {
            throw ProbeError("Check the speaker and microphone route. The requested audio mode was unavailable.")
        }
    }

    private func call(_ api: ParleyAPI, _ id: String, _ variant: EchoVariant) async throws -> EchoDevice {
        let mode: AVAudioSession.Mode = variant == .A ? .voiceChat : .videoChat
        let owner = AudioOwner.shared
        guard let factory = owner.rtc(for: self, mode: mode) else { throw ProbeError("Audio unavailable.") }
        let config = RTCConfiguration()
        config.sdpSemantics = .unifiedPlan
        config.iceServers = []
        let empty = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let peer = factory.peerConnection(with: config, constraints: empty, delegate: nil) else {
            throw ProbeError("Could not create test call.")
        }
        var peerID: String?
        stopAudio = { peer.close() }
        defer {
            stop()
            if let key = peerID { Task { await api.rtc("close", ["peer_id": key]) } }
        }
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: [
            "googEchoCancellation": "true", "googNoiseSuppression": "false",
            "googAutoGainControl": "false", "googHighpassFilter": "false"
        ])
        let track = factory.audioTrack(with: factory.audioSource(with: constraints), trackId: "mic")
        peer.add(track, streamIds: ["call"])
        let offer = try await peer.offer(for: RTCMediaConstraints(mandatoryConstraints: ["OfferToReceiveAudio": "true"], optionalConstraints: nil))
        try Task.checkCancellation()
        try await peer.setLocalDescription(offer)
        // Send a complete offer, including local candidates, instead of trickling ICE.
        for _ in 0..<100 {
            if peer.iceGatheringState == .complete { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try Task.checkCancellation()
        guard peer.iceGatheringState == .complete, let local = peer.localDescription else { throw ProbeError("ICE gathering timed out.") }
        let body = VoiceProtocol.probe(sdp: local.sdp, run: id, variant: variant).object
        let (answer, code) = await api.rtc("offer", body)
        guard code == 200, let (sdp, key) = VoiceProtocol.answer(answer) else { throw ProbeError("Test call failed (HTTP \(code)).") }
        peerID = key
        try Task.checkCancellation()
        try await peer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp))
        let deadline = Date().addingTimeInterval(35)
        var previous: EchoDevice?
        var verified: EchoDevice?
        var earliestSpeech: Date?
        while Date() < deadline {
            try await Task.sleep(nanoseconds: 250_000_000)
            if peer.connectionState == .connected && session.category == .playAndRecord {
                if earliestSpeech == nil { earliestSpeech = Date().addingTimeInterval(2.7) }
                let current = snapshot(variant)
                if let verified, current != verified {
                    throw ProbeError("Call audio settings changed during playback.")
                }
                do {
                    try checkRoute(mode)
                    if let earliestSpeech, Date() >= earliestSpeech, current == previous,
                       current.mode == mode.rawValue, current.channels > 0, current.sampleRate > 0 {
                        verified = current
                    }
                    previous = current
                } catch {
                    previous = nil
                    verified = nil
                }
            }
            if let verified, try await api.probe(id, "results")[variant.rawValue] != nil {
                return verified
            }
        }
        throw ProbeError("No stable speakerphone result. Last mode " + session.mode.rawValue)
    }

    private func record(_ signal: Data, _ variant: EchoVariant) async throws -> (Data, EchoDevice) {
        try session.setCategory(.playAndRecord, mode: .videoChat, options: [.defaultToSpeaker])
        try session.setActive(true)
        let engine = AVAudioEngine()
        let input = engine.inputNode
        try input.setVoiceProcessingEnabled(true)
        input.isVoiceProcessingAGCEnabled = false
        input.isVoiceProcessingBypassed = variant == .D
        guard input.isVoiceProcessingEnabled, input.isVoiceProcessingBypassed == (variant == .D) else {
            throw ProbeError("Could not configure voice processing.")
        }
        var ducking: String?
        if variant == .E {
            ducking = "system default"
            if #available(iOS 17.0, *) {
                var config = input.voiceProcessingOtherAudioDuckingConfiguration
                config.enableAdvancedDucking = false
                config.duckingLevel = .min
                input.voiceProcessingOtherAudioDuckingConfiguration = config
                let applied = input.voiceProcessingOtherAudioDuckingConfiguration
                let level = applied.duckingLevel == .min ? "minimum" : "level \(applied.duckingLevel.rawValue)"
                ducking = level + (applied.enableAdvancedDucking.boolValue ? ", advanced on" : ", advanced off")
            }
        }
        let player = AVAudioPlayerNode()
        let buffer = try ProbePCM.playback(signal)
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: buffer.format)
        let format = input.outputFormat(forBus: 0)
        let output = engine.outputNode.inputFormat(forBus: 0)
        guard session.isInputAvailable, output.sampleRate > 0, output.channelCount > 0,
              format.sampleRate > 0, format.channelCount == 1, format.commonFormat == .pcmFormatFloat32,
              !format.isInterleaved else { throw ProbeError("Missing or unsupported speaker/microphone format.") }
        let separate: AVAudioPlayer?
        if variant == .E {
            separate = try AVAudioPlayer(data: EchoSignal.wav(signal))
            separate?.prepareToPlay()
        } else {
            separate = nil
            player.scheduleBuffer(buffer, completionHandler: nil)
        }
        let tap = ProbeTap()
        tap.install(input, format)
        stopAudio = {
            separate?.stop()
            if separate == nil { player.stop() }
            engine.stop()
            input.removeTap(onBus: 0)
        }
        defer {
            stop()
        }
        engine.prepare()
        try engine.start()
        try checkRoute(.videoChat)
        if let separate {
            guard separate.play() else { throw ProbeError("Separate player could not start.") }
        } else {
            player.play()
        }
        try await Task.sleep(nanoseconds: 1_200_000_000)
        try checkRoute(.videoChat)
        let info = snapshot(variant, format: format, ducking: ducking)
        try await Task.sleep(nanoseconds: UInt64(signal.count) * 1_000_000_000 / 32000 + 300_000_000)
        try checkRoute(.videoChat)
        guard snapshot(variant, format: format, ducking: ducking) == info else {
            throw ProbeError("Audio settings changed during playback.")
        }
        stop()
        return (try tap.finish(format), info)
    }
}

// Copy the short tap into memory. Convert only after shutdown, off the render callback.
private final class ProbeTap {
    private let lock = NSLock()
    private var samples = [Float]()

    private var invalid = false

    nonisolated func install(_ input: AVAudioInputNode, _ expected: AVAudioFormat) {
        input.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in
            self.append(buffer, expected)
        }
    }

    private func append(_ buffer: AVAudioPCMBuffer, _ expected: AVAudioFormat) {
        lock.lock()
        defer { lock.unlock() }
        guard buffer.format == expected, let channel = buffer.floatChannelData?[0] else {
            invalid = true
            return
        }
        samples.append(contentsOf: UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)))
    }

    func finish(_ format: AVAudioFormat) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        guard !invalid, !samples.isEmpty, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
              let channel = buffer.floatChannelData?[0] else { throw ProbeError("No microphone samples.") }
        buffer.frameLength = buffer.frameCapacity
        samples.withUnsafeBufferPointer { channel.update(from: $0.baseAddress!, count: $0.count) }
        return try ProbePCM.convert(buffer)
    }
}

private enum ProbePCM {
    static let failure = ProbeError("Unable to convert test audio.")

    static func decode(_ mp3: Data) throws -> Data {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".mp3")
        defer { try? FileManager.default.removeItem(at: url) }
        try mp3.write(to: url)
        let file = try AVAudioFile(forReading: url)
        guard file.length > 0, Double(file.length) <= 30 * file.processingFormat.sampleRate,
              let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)) else { throw failure }
        try file.read(into: buffer)
        guard let signal = EchoSignal.padded(try convert(buffer)) else { throw failure }
        return signal
    }

    static func convert(_ input: AVAudioPCMBuffer) throws -> Data {
        let frames = Double(input.frameLength) * 16000 / input.format.sampleRate
        guard let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true),
              let output = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames + 1024)),
              let converter = AVAudioConverter(from: input.format, to: format) else { throw failure }
        var sent = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, state in
            if sent {
                state.pointee = .endOfStream
                return nil
            }
            sent = true
            state.pointee = .haveData
            return input
        }
        guard status != .error, output.frameLength > 0, let samples = output.int16ChannelData?[0] else { throw failure }
        return Data(bytes: samples, count: Int(output.frameLength) * 2)
    }

    static func playback(_ data: Data) throws -> AVAudioPCMBuffer {
        guard let format = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(data.count / 2)),
              let channel = buffer.floatChannelData?[0] else { throw failure }
        buffer.frameLength = buffer.frameCapacity
        data.withUnsafeBytes { raw in
            for i in 0..<(raw.count / 2) {
                let value = raw.loadUnaligned(fromByteOffset: 2 * i, as: Int16.self)
                channel[i] = Float(value) / 32768
            }
        }
        return buffer
    }
}
