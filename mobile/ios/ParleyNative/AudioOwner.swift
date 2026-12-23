import AVFoundation
import WebRTC

@MainActor
final class AudioOwner {
    static let shared = AudioOwner()
    private init() {}

    private(set) var current = AudioUse.none
    private weak var holder: AnyObject?
    private weak var reader: ReplyPlayer?

    // VERIFY-COMPILE: Check shared factory initialization and mode switches with the pinned WebRTC build.
    private static let factory: RTCPeerConnectionFactory = {
        RTCInitializeSSL()
        return RTCPeerConnectionFactory()
    }()

    func rtc(for client: AnyObject) -> RTCPeerConnectionFactory? {
        guard holder === client, current == .call || current == .dictation else { return nil }
        let config = RTCAudioSessionConfiguration.webRTC()
        config.category = AVAudioSession.Category.playAndRecord.rawValue
        config.mode = (current == .call ? AVAudioSession.Mode.voiceChat : .default).rawValue
        config.categoryOptions = AudioSessionController.options(for: .playAndRecord).subtracting(.mixWithOthers)
        RTCAudioSessionConfiguration.setWebRTC(config)
        return Self.factory
    }

    func request(_ use: AudioUse, by client: AnyObject) -> String? {
        // The holder is weak: one that went away without releasing must not block audio forever.
        if holder == nil { current = .none }
        if let reason = current.refusal(for: use) { return reason }
        AudioSessionController.shared.cancelPendingReset()
        current = use
        holder = client
        return nil
    }

    func recordClip(_ clip: Dictation, for call: CallSession?) -> String? {
        if let call {
            return current == .call && holder === call ? nil : "The call has ended."
        }
        return request(.dictation, by: clip)
    }

    // Bluetooth profiles can also represent room speakers. Require a headphone route.
    var headphones: Bool {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        return outputs.count == 1 && outputs.first?.portType == .headphones
    }

    func read(_ player: ReplyPlayer, for call: CallSession?) -> String? {
        if let call {
            return current == .call && holder === call ? nil : "The call has ended."
        }
        if current == .meeting {
            guard MeetingRecorder.shared.isRecording, NativeRecorder.shared.isRunning else {
                return "Wait for the meeting recorder to finish changing state."
            }
            if let reason = current.refusal(for: .readAloud, headphones: headphones) { return reason }
            reader = player
            return nil
        }
        return request(.readAloud, by: player)
    }

    func release(_ client: AnyObject) {
        if reader === client { reader = nil }
        guard holder === client else { return }
        reader?.stop()
        holder = nil
        current = .none
    }
}
