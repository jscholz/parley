import Foundation
import CoreFoundation

/// Only the codec handles untyped JSON. The socket and data channel use different reply IDs.
struct VoiceProtocol: Sendable {
    enum Transport: String { case dc, socket, signaling }
    enum Failure: String, Error { case invalid, version }
    enum Kind: String, Sendable {
        case ack, finish, streamWords = "transcript", dictationFinal = "dictation-final"
        case offer, answer, start, ready, error, listening
        case sttDown = "stt-down", sttUp = "stt-up"
        case state = "live-state", transcript = "live-transcript", delegation = "live-delegation"
        case recording = "live-recording", camera = "live-camera", quality = "link-quality"
        case warning = "live-idle-warning", cleared = "live-idle-cleared"
        case held = "live-reply-held", dropped = "live-reply-dropped"
        case reply = "live-reply", end = "live-reply-end", interrupted = "live-interrupted"
        case playout = "live-playout", playback = "live-playback"
        case audioRoute = "live-audio-route"
        case mute = "meeting-mute", profile = "agent-profile", keepalive = "live-keepalive"
        case piece = "live-frame", cameraOff = "live-camera-off"
        case photo = "camera-frame", photoOff = "camera-off"
    }

    let kind: Kind

    let state, detail, code, captureID, role, text, itemID, speakMode: String?
    let sequence: Int?
    let secondsLeft: Double?
    let isFinal: Bool?
    let interrupted, speakControl, playbackAck: Bool
    let replyID: UInt32?
    var isReconnecting: Bool { kind == .state && state == "reconnecting" }

    // Keep Foundation objects local to the JSON boundary. Preserve opaque
    // live_ask keys for round trips without passing their object graph to actors.
    private enum Value: Sendable {
        case string(String), strings([String]), integer(Int), number(Double), bool(Bool)
        case container(Data), null

        // VERIFY-COMPILE: Run the integral float and numeric Bool tests against Apple Foundation.
        init(_ value: Any) {
            if let text = value as? String { self = .string(text) }
            else if let strings = value as? [String] { self = .strings(strings) }
            else if let n = value as? NSNumber {
                if CFGetTypeID(n) == CFBooleanGetTypeID() { self = .bool(n.boolValue) }
                else if let integer = n as? Int { self = .integer(integer) }
                else { self = .number(n.doubleValue) }
            } else if value is NSNull { self = .null }
            else if let data = try? JSONSerialization.data(withJSONObject: value) {
                self = .container(data)
            } else { self = .null }
        }

        var json: Any {
            switch self {
            case .string(let value): return value
            case .strings(let value): return value
            case .integer(let value): return value
            case .number(let value): return value
            case .bool(let value): return value
            case .container(let data): return (try? JSONSerialization.jsonObject(with: data)) ?? NSNull()
            case .null: return NSNull()
            }
        }
    }

    private let fields: [String: Value]

    private init(kind: Kind, fields: [String: Any]) {
        self.kind = kind
        self.fields = fields.mapValues(Value.init)
        sequence = fields["seq"] as? Int
        state = fields["state"] as? String
        detail = fields["detail"] as? String
        code = fields["code"] as? String
        captureID = fields["capture_id"] as? String
        role = fields["role"] as? String
        text = fields["text"] as? String
        itemID = fields["item_id"] as? String
        speakMode = fields["meetingAgentSpeak"] as? String
        secondsLeft = fields["seconds_left"] as? Double
        isFinal = fields["is_final"] as? Bool
        interrupted = fields["interrupted"] as? Bool == true
        speakControl = fields["speak_control"] as? Bool == true
        playbackAck = fields["playback_ack"] as? Bool == true
        replyID = fields["reply_id"] as? UInt32
    }

    var metadata: LiveMetadata? {
        guard case .container(let data)? = fields["live_ask"] else { return nil }
        return try? JSONDecoder().decode(LiveMetadata.self, from: data)
    }

    private enum Field {
        case string, nullable, strings, object, bool, number, integer, group

        func accepts(_ value: Any) -> Bool {
            switch self {
            case .string: return value is String
            case .nullable: return value is NSNull || value is String
            case .strings: return value is [String]
            case .object: return value is [String: Any]
            default:
                guard let n = value as? NSNumber else { return false }
                // NSNumber bridges 0 and 1 to Bool too. Check the JSON primitive first.
                let boolean = CFGetTypeID(n) == CFBooleanGetTypeID()
                if self == .bool { return boolean }
                guard !boolean, n.doubleValue.isFinite else { return false }
                if self == .number { return true }
                let limit: Double = self == .group ? 4294967296 : 9007199254740992
                return n.doubleValue >= (self == .group ? 1 : 0) && n.doubleValue < limit && n.doubleValue.rounded() == n.doubleValue
            }
        }
    }

    private typealias Shape = [String: Field]
    private static func shape(_ kind: Kind, _ transport: Transport) -> (required: Shape, optional: Shape) {
        let profile: Shape = ["agentLabel": .string, "agentAliases": .strings, "agentAbout": .string, "meetingAgentSpeak": .string]
        let admission = profile.merging(["echoCancelled": .bool, "recorder_ms": .integer]) { _, new in new }
        switch kind {
        case .offer:
            return (["mode": .string, "sdp": .string], admission.merging([
                "meeting": .string, "chat_id": .string, "capture_id": .string, "liveCallSave": .string,
                "run_id": .string, "variant": .string, "conv_name": .nullable, "voice": .string, "keyterms": .strings,
                "callCues": .string]) { _, new in new })
        case .answer: return (["sdp": .string, "peer_id": .string], ["mode": .string])
        case .start:
            return (["mode": .string, "meeting": .string, "capture_id": .string, "chat_id": .string,
                     "liveCallSave": .string, "muted": .bool], admission.merging(["continuous_pcm": .bool]) { _, new in new })
        case .ack: return (["seq": .integer], [:])
        case .finish: return ([:], ["two_pass": .bool])
        case .streamWords: return (["role": .string, "text": .string, "is_final": .bool], [:])
        case .dictationFinal: return (["id": .nullable], ["text": .string, "error": .string])
        case .ready: return ([:], ["speak_control": .bool])
        case .error: return ([:], ["code": .string])
        case .state: return (["state": .string], ["detail": .string])
        case .transcript:
            return (["role": .string, "text": .string, "item_id": .string, "is_final": .bool],
                    ["interrupted": .bool, "live_ask": .object])
        case .delegation: return (["state": .string], ["request": .string, "detail": .string])
        case .recording: return ([:], ["state": .string, "capture_id": .string, "detail": .string])
        case .camera: return (["state": .string], ["dropped": .integer])
        case .warning: return ([:], ["seconds_left": .number])
        case .quality: return (["state": .string], ["stalled_s": .number])
        case .held: return ([:], ["held_id": .string, "held_seq": .integer, "seq": .integer,
                                  "expires_ms": .integer, "utterance_id": .nullable])
        case .dropped: return ([:], ["held_id": .string, "reason": .string, "seq": .integer])
        case .reply: return (["reply_id": .group], ["playback_ack": .bool])
        case .end: return (["reply_id": .group], [:])
        case .interrupted:
            if transport == .socket { return (["reply_id": .group], [:]) }
            return ([:], ["reply_id": .group])
        case .playout: return (["reply_id": .string, "sent_ms": .integer, "at_sample": .integer], [:])
        case .playback:
            return (["reply_id": transport == .socket ? .group : .string, "played_ms": .integer,
                     "at_sample": .integer], ["queued_ms": .integer])
        case .audioRoute: return (["output": .string], [:])
        case .mute: return (["muted": .bool], [:])
        case .profile: return ([:], profile)
        case .piece: return (["id": .integer, "part": .integer, "parts": .integer, "data": .string], [:])
        case .photo: return (["jpeg": .string], [:])
        case .cameraOff, .photoOff, .listening, .sttDown, .sttUp, .cleared, .keepalive: return ([:], [:])
        }
    }

    // Existing readers tolerate absent or mistyped payload fields. Preserve their
    // local fallbacks while keeping the contract decoder strict for new callers.
    enum Policy { case strict, receiving }
    static func decode(_ data: Data, transport: Transport, policy: Policy = .strict) throws -> VoiceProtocol? {
        // A socket fragment must throw a parser error for the retry path.
        let options: JSONSerialization.ReadingOptions = policy == .receiving && transport == .socket ? [] : .fragmentsAllowed
        guard let input = try JSONSerialization.jsonObject(with: data, options: options) as? [String: Any] else {
            throw Failure.invalid
        }
        return try decodeObject(input, transport: transport, policy: policy)
    }

    private static func decodeObject(_ object: [String: Any], transport: Transport, policy: Policy) throws -> VoiceProtocol? {
        var input = object
        guard let type = input["type"] as? String else { throw Failure.invalid }
        guard let kind = Kind(rawValue: type) else { return nil }
        if policy == .strict, let version = input["version"], !Field.integer.accepts(version) || (version as? Int) != 1 {
            throw Failure.version
        }
        if kind == .offer {
            if let name = input["conv_name"], !Field.nullable.accepts(name) { throw Failure.invalid }
            if let legacy = input["session_id"] {
                guard let name = legacy as? String else { throw Failure.invalid }
                if (input["conv_name"] as? String ?? "").isEmpty && !name.isEmpty { input["conv_name"] = name }
            }
        }
        if transport != .socket && [Kind.streamWords, .dictationFinal, .finish, .ack].contains(kind) { return nil }
        let dictation = transport == .socket && kind == .start && input["sample_rate"] != nil
        if policy == .strict, kind == .start, !dictation, input["mode"] as? String != "live" || input["liveCallSave"] as? String != "off" {
            throw Failure.invalid
        }
        var (required, optional) = shape(kind, transport)
        if dictation {
            required = ["take_id": .string, "chat_id": .string, "sample_rate": .integer, "keyterms": .strings]
            optional = ["resume_from": .integer]
        }
        var fields: [String: Any] = [:]
        for (key, rule) in required.merging(optional, uniquingKeysWith: { _, new in new }) {
            guard let value = input[key] else {
                if required[key] != nil && policy == .strict { throw Failure.invalid }
                continue
            }
            // Receiving uses the same conditional Foundation casts as the old UI.
            // In particular, a bad optional field must not hide a terminal state.
            if policy == .strict && !rule.accepts(value) { throw Failure.invalid }
            fields[key] = value
        }
        if kind == .audioRoute, let output = fields["output"] as? String {
            fields["output"] = (CallAudioOutput(rawValue: output) ?? .other).rawValue
        }
        return VoiceProtocol(kind: kind, fields: fields)
    }

    var object: [String: Any] {
        var result = fields.mapValues { $0.json }
        result["type"] = kind.rawValue
        return result
    }

    func encode(transport: Transport) throws -> Data {
        guard let checked = try Self.decodeObject(object, transport: transport, policy: .strict) else {
            throw Failure.invalid
        }
        return try JSONSerialization.data(withJSONObject: checked.object, options: .withoutEscapingSlashes)
    }

    static func dictation(chat: String, take: String, terms: [String], resume: Int) -> VoiceProtocol {
        VoiceProtocol(kind: .start, fields: ["chat_id": chat, "take_id": take, "sample_rate": 16000,
                                              "keyterms": terms, "resume_from": resume])
    }

    static func finish(twoPass: Bool) -> VoiceProtocol {
        VoiceProtocol(kind: .finish, fields: ["two_pass": twoPass])
    }

    static func probe(sdp: String, run: String, variant: EchoVariant) -> VoiceProtocol {
        VoiceProtocol(kind: .offer, fields: ["mode": "probe", "sdp": sdp, "run_id": run, "variant": variant.rawValue])
    }

    /// `callCues: stream`: the bridge renders the call's cues (ready, hand-over, answer) into the call audio it sends
    /// (audio-bridge/live_cues.py), so they play through WebRTC's own voice-processing output and the echo canceller
    /// has them as far-end audio. The app plays no cue of its own during a call (docs/LIVE_VOICE.md §Call cues).
    static func offer(sdp: String, chat: String, keyterms: [String], save: LiveCallSave) -> VoiceProtocol {
        VoiceProtocol(kind: .offer, fields: ["mode": "live", "sdp": sdp, "chat_id": chat, "conv_name": NSNull(),
                                            "keyterms": keyterms, "echoCancelled": true, "liveCallSave": save.rawValue,
                                            "callCues": "stream"])
    }

    // HTTP responses may lack type or mode. Both call paths historically require only these two fields.
    static func answer(_ body: [String: Any]) -> (sdp: String, peer: String)? {
        guard let sdp = body["sdp"] as? String, let peer = body["peer_id"] as? String else { return nil }
        return (sdp, peer)
    }

    static func profile(_ values: [String: Any]) -> VoiceProtocol {
        let keys = shape(.profile, .dc).optional
        return VoiceProtocol(kind: .profile, fields: values.filter { keys[$0.key]?.accepts($0.value) == true })
    }

    static func speak(_ mode: String) -> VoiceProtocol { profile(["meetingAgentSpeak": mode]) }
    static func mute(_ muted: Bool) -> VoiceProtocol { VoiceProtocol(kind: .mute, fields: ["muted": muted]) }
    static func playback(_ id: UInt32, played: Int, sample: Int, queued: Int) -> VoiceProtocol {
        VoiceProtocol(kind: .playback, fields: ["reply_id": id, "played_ms": played, "at_sample": sample, "queued_ms": queued])
    }

    /// The data channel's form (a Realtime call): the reply id is the bridge's string from `live-playout`.
    static func playback(reply: String, played: Int, sample: Int, queued: Int) -> VoiceProtocol {
        VoiceProtocol(kind: .playback, fields: ["reply_id": reply, "played_ms": played, "at_sample": sample, "queued_ms": queued])
    }

    static func start(profile: [String: Any], meeting: String, capture: String, chat: String,
                      muted: Bool, offset: Int64?, echoCancelled: Bool) -> VoiceProtocol {
        var fields = Self.profile(profile).fields.mapValues { $0.json }
        fields.merge(["mode": "live", "meeting": meeting, "capture_id": capture, "chat_id": chat,
                      "liveCallSave": "off", "muted": muted, "echoCancelled": echoCancelled,
                      "continuous_pcm": true]) { _, new in new }
        fields["recorder_ms"] = offset
        return VoiceProtocol(kind: .start, fields: fields)
    }

    static func audioRoute(_ output: CallAudioOutput) -> VoiceProtocol {
        VoiceProtocol(kind: .audioRoute, fields: ["output": output.rawValue])
    }

    static func photo(_ jpeg: Data) -> VoiceProtocol {
        VoiceProtocol(kind: .photo, fields: ["jpeg": jpeg.base64EncodedString()])
    }

    static var photoOff: VoiceProtocol { VoiceProtocol(kind: .photoOff, fields: [:]) }
    static var listening: VoiceProtocol { VoiceProtocol(kind: .listening, fields: [:]) }
    static var keepalive: Data { Data(#"{"type":"live-keepalive"}"#.utf8) }
    static var cameraOff: Data { Data(#"{"type":"live-camera-off"}"#.utf8) }

    // Base64 fragments are JSON-safe. Keep slashes unescaped to bound each piece.
    static func piece(id: Int, part: Int, count: Int, base64: String) -> Data {
        Data(#"{"type":"live-frame","id":\#(id),"part":\#(part),"parts":\#(count),"data":"\#(base64)"}"#.utf8)
    }
}
