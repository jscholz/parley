#if os(iOS)
import AVFoundation
typealias CallAudioPort = AVAudioSession.Port
#else
// AVAudioSession is unavailable in the macOS Core test target.
enum CallAudioPort {
    case builtInSpeaker, builtInReceiver, headphones, headsetMic, usbAudio, lineOut
    case bluetoothA2DP, bluetoothHFP, bluetoothLE, airPlay
}
#endif

enum CallAudioOutput: String {
    case speaker, receiver, headphones, bluetooth, other

    init(port: CallAudioPort) {
        switch port {
        case .builtInSpeaker: self = .speaker
        case .builtInReceiver: self = .receiver
        case .headphones, .headsetMic, .usbAudio, .lineOut: self = .headphones
        case .bluetoothA2DP, .bluetoothHFP, .bluetoothLE: self = .bluetooth
        default: self = .other
        }
    }
}

struct CallAudioRoute {
    static let debounceNS: UInt64 = 300_000_000
    private var lastSent: CallAudioOutput?
    private var pending: CallAudioOutput?
    private var deadline: UInt64 = 0

    // Repeated notifications for the same output leave its deadline alone.
    mutating func observe(_ output: CallAudioOutput, now: UInt64) -> Bool {
        guard output != pending else { return false }
        pending = output == lastSent ? nil : output
        deadline = now + Self.debounceNS
        return pending != nil
    }

    func due(now: UInt64) -> CallAudioOutput? {
        now >= deadline ? pending : nil
    }

    mutating func finish(sent: Bool) {
        if sent { lastSent = pending }
        pending = nil
    }
}
