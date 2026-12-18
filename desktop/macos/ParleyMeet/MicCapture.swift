import AVFoundation
import Foundation

/// The microphone, through AVAudioEngine on the system's default input (what Parley and Granola follow).
final class MicCapture {
    typealias Handler = (_ buffer: AVAudioPCMBuffer, _ hostTime: UInt64) -> Void

    private var engine: AVAudioEngine?
    private var observer: NSObjectProtocol?
    private(set) var format: AVAudioFormat?
    private(set) var voiceProcessing = false

    /// `onConfigurationChange` fires (off the notification's own call stack) when the input device or its
    /// format changed and the engine has stopped: the owner restarts capture into a new file.
    func start(voiceProcessing wanted: Bool, handler: @escaping Handler, onConfigurationChange: @escaping () -> Void) throws {
        stop()
        let engine = AVAudioEngine()
        let input = engine.inputNode
        voiceProcessing = false
        if wanted {
            // Apple's echo canceller. Whether it removes another app's call audio is what the spike measures.
            try input.setVoiceProcessingEnabled(true)
            input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
            voiceProcessing = true
        }
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw CA.Failure(what: "open the microphone (no input device)", status: kAudioHardwareBadDeviceError)
        }
        self.format = format
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, when in
            handler(buffer, when.isHostTimeValid ? when.hostTime : mach_absolute_time())
        }
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil) { _ in
            // Never tear the engine down inside this handler (Apple: deadlock).
            DispatchQueue.main.async(execute: onConfigurationChange)
        }
        engine.prepare()
        try engine.start()
        self.engine = engine
    }

    func stop() {
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = nil
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        engine = nil
    }
}
