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
                Text("Put the phone on a table at normal call volume. Disconnect headphones and Bluetooth audio. Stay quiet for about 4 minutes. The camera test uses video locally only if already authorized.")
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
                            resultRow(variant, row)
                        }
                    }
                    Text("More negative dBFS means less sound came back. Reduction compares each part with the same part of D. Near the noise floor, room noise can mask the echo.").font(.caption)
                }
            }
        }
        .navigationTitle("Echo test")
        .task { await test.restore(api) }
        .onDisappear { test.cancel() }
        .onChange(of: phase) { _, value in if value == .background { test.cancel() } }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)
            .receive(on: DispatchQueue.main)) { note in
            guard let type = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
                  type == AVAudioSession.InterruptionType.began.rawValue else { return }
            test.cancel()
        }
    }

    private func resultRow(_ variant: EchoVariant, _ row: EchoResult) -> some View {
        let lines = resultLines(variant, row)
        return VStack(alignment: .leading, spacing: 4) {
            Text("\(variant.rawValue) · \(variant.title)").bold()
            ForEach(Array(lines.enumerated()), id: \.offset) { item in
                Text(item.element)
            }
        }.font(.subheadline).monospacedDigit()
    }

    /// The row's text, built outside the view builder (one long builder
    /// expression is more than the type checker will take).
    private func resultLines(_ variant: EchoVariant, _ row: EchoResult) -> [String] {
        var lines: [String] = []
        if let device = row.device {
            lines.append(device.mode + " · " + device.input + " → " + device.output)
            if let mic = device.activeMic { lines.append("Microphone mode " + mic) }
            if let ducking = device.ducking { lines.append("Includes system ducking (dB unknown) · " + ducking) }
            if device.ok == false {
                let outcome: String = device.skipped == true ? "Skipped" : "Failed"
                let step: String = device.step ?? ""
                let reason: String = device.error ?? ""
                lines.append(outcome + " · " + step + " · " + reason)
            }
        }
        if let passages = row.passages {
            lines.append("Time to converge · " + passages.map { $0.label }.joined(separator: ", "))
        }
        if let overall = row.overall, let first = row.first, let steady = row.steady,
           let delay = row.delay_ms, let source = row.lag_source {
            lines.append(String(format: "Coherence %.3f · lag %.0f ms · %@", overall.coherence, delay, source))
            if overall.erle != nil { lines.append(variant.comparison(row)) }
            lines.append(String(format: "%.1f dBFS · %+.1f dB over noise", overall.level, overall.above_noise))
            lines.append(String(format: "First 0.5 s %.1f → steady %.1f dBFS", first.level, steady.level))
            if variant != .D, let early = first.erle, let later = steady.erle {
                lines.append(String(format: "Reduction %.1f → %.1f dB", early, later))
            }
        }
        return lines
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

    private let latest = "parley.echo.latest"
    private let pending = "parley.echo.pending."
    private var step = ""
    private var observed: EchoDevice?
    private var timings = [String: Double]()
    private var started = Date()

    private func mark(_ name: String) {
        step = name
        timings[name] = Date().timeIntervalSince(started)
    }

    func restore(_ api: ParleyAPI) async {
        let defaults = UserDefaults.standard
        guard !running, let id = defaults.string(forKey: latest) else { return }
        do {
            let saved = try await api.probe(id, "results")
            guard !running, defaults.string(forKey: latest) == id else { return }
            rows = saved
            for key in defaults.dictionaryRepresentation().keys where key.hasPrefix(pending) {
                guard !running, !Task.isCancelled else { return }
                let runID = String(key.dropFirst(pending.count).prefix(32))
                guard runID.count == 32, runID.allSatisfy({ $0.isHexDigit }),
                      let data = defaults.data(forKey: key) else { continue }
                do {
                    let updated = try await api.probe(runID, "results", data: data)
                    defaults.removeObject(forKey: key)
                    if !running && runID == id && defaults.string(forKey: latest) == id { rows = updated }
                } catch ParleyAPI.APIError.badStatus(404) {
                    // The bridge retains only ten runs.
                    defaults.removeObject(forKey: key)
                } catch {
                    if !running { status = "Result upload pending · " + error.localizedDescription }
                }
            }
        } catch {
            if !running { status = "Could not restore results · " + error.localizedDescription }
        }
    }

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
        var preparation = "Generating test speech"
        let signal: Data
        do {
            let mp3 = try await api.speech(for: EchoSignal.paragraph, voice: settings?.voice ?? "aura-2-thalia-en")
            preparation = "Decoding test speech"
            signal = try ProbePCM.decode(mp3)
            try Task.checkCancellation()
            preparation = "Uploading the reference audio"
            _ = try await api.probe(id, "reference", data: signal)
            UserDefaults.standard.set(id, forKey: latest)
        } catch ParleyAPI.APIError.badStatus(let code) {
            throw ProbeError("\(preparation) failed (HTTP \(code)).")
        } catch {
            throw ProbeError("\(preparation) failed — \(error.localizedDescription)")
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
        for (index, variant) in EchoVariant.allCases.enumerated() {
            try Task.checkCancellation()
            status = "\(index + 1) of \(EchoVariant.allCases.count) · \(variant.title)…"
            started = Date()
            timings = [:]
            observed = nil
            var failure: String?
            var failedStep: String?
            let skipped = variant == .I && AVCaptureDevice.authorizationStatus(for: .video) != .authorized
            do {
                if skipped {
                    mark("Camera permission")
                    throw ProbeError("Camera access has not been granted.")
                } else if variant.rtc {
                    mark("Create call")
                    observed = try await call(api, id, variant)
                } else {
                    mark("Wait for WebRTC release")
                    let audio = RTCAudioSession.sharedInstance()
                    for _ in 0..<50 {
                        if !audio.isActive { break }
                        try await Task.sleep(nanoseconds: 100_000_000)
                    }
                    try await Task.sleep(nanoseconds: 400_000_000)
                    guard !audio.isActive else { throw ProbeError("WebRTC still active.") }
                    usedLocalAudio = true
                    let (data, info) = try await record(EchoSignal.local(signal), variant)
                    observed = info
                    try Task.checkCancellation()
                    mark("Upload and align")
                    let result = try await api.probe(id, variant.rawValue, data: data)
                    guard result[variant.rawValue]?.overall != nil else { throw ProbeError("No reliable D alignment.") }
                }
            } catch {
                failedStep = step
                let ns = error as NSError
                failure = Task.isCancelled ? "Cancelled" : "\(ns.localizedDescription) (\(ns.domain) \(ns.code))"
                if let apiError = error as? ParleyAPI.APIError, case .badStatus(let code) = apiError {
                    failure = code == 422 ? "HTTP 422 · No reliable baseline pilot" : "HTTP \(code)"
                }
            }
            var report = observed ?? snapshot(variant)
            stop()
            if variant.rtc && !skipped {
                mark("Release WebRTC")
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
                if !stopped {
                    failedStep = failedStep ?? step
                    failure = (failure ?? "") + " WebRTC audio did not shut down."
                }
            }
            mark("Finished")
            report.ok = failure == nil
            report.skipped = skipped
            report.step = failedStep
            report.error = failure.map { String($0.prefix(500)) }
            report.timings = timings
            if failure != nil { failures.append(variant.rawValue) }
            // Closing the screen cancels capture but must not cancel this POST.
            let key = pending + id + variant.rawValue
            do {
                let data = try JSONEncoder().encode(report)
                UserDefaults.standard.set(data, forKey: key)
                rows = try await Task { @MainActor in
                    try await api.probe(id, "results", data: data)
                }.value
                UserDefaults.standard.removeObject(forKey: key)
            } catch {
                failures.append(variant.rawValue + " · result pending · " + error.localizedDescription)
            }
            try Task.checkCancellation()
        }
        status = failures.isEmpty ? "Complete" : "Incomplete · " + failures.joined(separator: "\n")
    }

    private func describe(_ format: AVAudioFormat) -> String {
        let layout = format.isInterleaved ? "interleaved" : "planar"
        return "\(format.sampleRate) Hz, \(format.channelCount) ch, \(format.commonFormat), \(layout)"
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
        let rtc = variant.rtc
        var info = EchoDevice(variant: variant.rawValue, mode: session.mode.rawValue,
                          input: session.currentRoute.inputs.first?.portType.rawValue ?? "none",
                          output: session.currentRoute.outputs.first?.portType.rawValue ?? "none",
                          ios: UIDevice.current.systemVersion, volume: session.outputVolume,
                          sampleRate: format?.sampleRate ?? session.sampleRate,
                          channels: format.map { Int($0.channelCount) } ?? session.inputNumberOfChannels,
                          activeMic: rtc ? name(AVCaptureDevice.activeMicrophoneMode) : nil,
                          preferredMic: rtc ? name(AVCaptureDevice.preferredMicrophoneMode) : nil,
                          ducking: ducking)
        info.sessionRate = session.sampleRate
        info.inputChannels = session.inputNumberOfChannels
        info.outputChannels = session.outputNumberOfChannels
        info.inputAvailable = session.isInputAvailable
        info.tapFormat = format.map { describe($0) }
        return info
    }

    private func checkRoute(_ mode: AVAudioSession.Mode) throws {
        guard session.outputVolume > 0 else { throw ProbeError("Turn up the volume and run again.") }
        guard session.mode == mode, session.currentRoute.outputs.first?.portType == .builtInSpeaker,
              session.currentRoute.inputs.first?.portType == .builtInMic else {
            throw ProbeError("Check the speaker and microphone route. The requested audio mode was unavailable.")
        }
    }

    private func call(_ api: ParleyAPI, _ id: String, _ variant: EchoVariant) async throws -> EchoDevice {
        let mode: AVAudioSession.Mode = variant == .B ? .videoChat : .voiceChat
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
        mark("Gather ICE")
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
        mark("Exchange offer")
        let (answer, code) = await api.rtc("offer", body)
        guard code == 200, let (sdp, key) = VoiceProtocol.answer(answer) else { throw ProbeError("Test call failed (HTTP \(code)).") }
        peerID = key
        try Task.checkCancellation()
        try await peer.setRemoteDescription(RTCSessionDescription(type: .answer, sdp: sdp))
        mark("Wait for stable call audio")
        let deadline = Date().addingTimeInterval(65)
        let camera = variant == .I ? ProbeCamera() : nil
        defer { camera?.stop() }
        var cameraStarted = false
        var previous: EchoDevice?
        var verified: EchoDevice?
        var earliestSpeech: Date?
        while Date() < deadline {
            try await Task.sleep(nanoseconds: 250_000_000)
            if peer.connectionState == .connected && session.category == .playAndRecord {
                if earliestSpeech == nil { earliestSpeech = Date().addingTimeInterval(2.7) }
                let current = snapshot(variant)
                observed = current
                if let verified, current != verified, variant != .I {
                    throw ProbeError("Call audio settings changed during playback.")
                }
                do {
                    try checkRoute(mode)
                    if let earliestSpeech, Date() >= earliestSpeech, current == previous,
                       current.mode == mode.rawValue, current.channels > 0, current.sampleRate > 0 {
                        if verified == nil { mark("Await bridge recording") }
                        verified = current
                    }
                    previous = current
                } catch {
                    previous = nil
                    verified = nil
                }
            }
            guard let verified else { continue }
            let poll = Date()
            let (table, elapsed) = try await api.probeResponse(id, "results")
            if let camera, !cameraStarted, let elapsed {
                // Approximate one-way HTTP latency with half the round trip.
                let speech = elapsed / 1000 + Date().timeIntervalSince(poll) / 2
                if speech >= 4 {
                    mark("Camera start")
                    guard speech < 5 else { throw ProbeError("Missed camera start window.") }
                    let delay = max(0, 4.5 - speech)
                    try await Task.sleep(nanoseconds: UInt64(delay * 1e9))
                    timings["Speech start"] = Date().timeIntervalSince(started) - speech - delay
                    mark("Request camera")
                    try await camera.start(duration: 9 - speech - delay)
                    cameraStarted = true
                    mark("Camera running")
                }
            }
            if table[variant.rawValue]?.overall != nil {
                guard camera == nil || cameraStarted else { throw ProbeError("Missing camera timing.") }
                return verified
            }
        }
        throw ProbeError("No stable speakerphone result. Last mode " + session.mode.rawValue)
    }

    private func record(_ signal: Data, _ variant: EchoVariant) async throws -> (Data, EchoDevice) {
        mark("Set category")
        try session.setCategory(.playAndRecord, mode: .videoChat, options: [.defaultToSpeaker])
        mark("Activate audio")
        try session.setActive(true)
        mark("Enable voice processing")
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
        mark("Configure playback")
        let player = AVAudioPlayerNode()
        let buffer = try ProbePCM.playback(signal)
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: buffer.format)
        let format = input.outputFormat(forBus: 0)
        let output = engine.outputNode.inputFormat(forBus: 0)
        mark("Check engine formats")
        func engineInfo() -> EchoDevice {
            var info = snapshot(variant, format: input.outputFormat(forBus: 0), ducking: ducking)
            info.playbackFormat = describe(engine.outputNode.inputFormat(forBus: 0))
            return info
        }
        observed = engineInfo()
        guard session.isInputAvailable, output.sampleRate > 0, output.channelCount > 0,
              format.sampleRate > 0, format.channelCount > 0, format.commonFormat == .pcmFormatFloat32 else { throw ProbeError("Missing or unsupported speaker/microphone format.") }
        mark("Prepare player")
        let separate: AVAudioPlayer?
        if variant == .E {
            separate = try AVAudioPlayer(data: EchoSignal.wav(signal))
            separate?.prepareToPlay()
        } else {
            separate = nil
            player.scheduleBuffer(buffer, completionHandler: nil)
        }
        mark("Install input tap")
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
        mark("Start engine")
        engine.prepare()
        try engine.start()
        observed = engineInfo()
        mark("Play and record")
        // Voice processing can select voiceChat when its audio unit starts.
        try checkRoute(session.mode == .voiceChat ? .voiceChat : .videoChat)
        if let separate {
            guard separate.play() else { throw ProbeError("Separate player could not start.") }
        } else {
            player.play()
        }
        let info = engineInfo()
        observed = info
        try await Task.sleep(nanoseconds: 1_200_000_000)
        observed = engineInfo()
        try checkRoute(session.mode == .voiceChat ? .voiceChat : .videoChat)
        try await Task.sleep(nanoseconds: UInt64(signal.count) * 1_000_000_000 / 32000 + 300_000_000)
        observed = engineInfo()
        try checkRoute(session.mode == .voiceChat ? .voiceChat : .videoChat)
        guard observed == info else {
            throw ProbeError("Audio settings changed during playback.")
        }
        stop()
        mark("Convert channel 0")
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
        // Voice processing normally delivers mono. For an array, retain
        // channel zero only, including when the channels are interleaved.
        let count = Int(buffer.frameLength)
        if buffer.stride == 1 {
            samples.append(contentsOf: UnsafeBufferPointer(start: channel, count: count))
        } else {
            for frame in 0..<count { samples.append(channel[frame * buffer.stride]) }
        }
    }

    func finish(_ format: AVAudioFormat) throws -> Data {
        lock.lock()
        defer { lock.unlock() }
        guard !invalid else { throw ProbeError("Microphone tap format changed.") }
        guard !samples.isEmpty,
              let mono = AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: AVAudioFrameCount(samples.count)),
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
        if let error { throw error }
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

// Mirror LiveCamera's video-only session. Discard all frames locally.
private final class ProbeCamera: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    private let queue = DispatchQueue(label: "parley.echo.camera")
    private let session = AVCaptureSession()

    func start(duration: TimeInterval) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            queue.async { [self] in
                do {
                    let end = DispatchTime.now() + duration
                    session.automaticallyConfiguresApplicationAudioSession = false
                    if session.canSetSessionPreset(.hd1280x720) { session.sessionPreset = .hd1280x720 }
                    guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .front)
                        ?? AVCaptureDevice.default(for: .video) else { throw ProbeError("Camera unavailable.") }
                    let input = try AVCaptureDeviceInput(device: device)
                    guard session.canAddInput(input) else { throw ProbeError("Cannot attach camera.") }
                    session.addInput(input)
                    let output = AVCaptureVideoDataOutput()
                    guard session.canAddOutput(output) else { throw ProbeError("Cannot attach video output.") }
                    session.addOutput(output)
                    output.alwaysDiscardsLateVideoFrames = true
                    output.setSampleBufferDelegate(self, queue: queue)
                    if let connection = output.connection(with: .video), connection.isVideoMirroringSupported {
                        connection.automaticallyAdjustsVideoMirroring = false
                        connection.isVideoMirrored = false
                    }
                    session.startRunning()
                    guard session.isRunning, !session.isInterrupted else { throw ProbeError("Camera failed to start.") }
                    queue.asyncAfter(deadline: end) { [self] in session.stopRunning() }
                    continuation.resume(returning: ())
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    func stop() {
        queue.async { [self] in session.stopRunning() }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput buffer: CMSampleBuffer, from connection: AVCaptureConnection) {}
}
