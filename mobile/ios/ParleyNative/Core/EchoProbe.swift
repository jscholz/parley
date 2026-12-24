import Foundation

enum EchoVariant: String, CaseIterable {
    case A, F, J, H, H2, G, I, B, D, C, E

    var rtc: Bool { self != .D && self != .C && self != .E }

    var title: String {
        switch self {
        case .A: return "Call path today"
        case .F: return "Three replies"
        case .J: return "Short cut replies"
        case .H: return "Pre-conditioned, quiet"
        case .H2: return "Pre-conditioned, chime"
        case .G: return "After a long pause"
        case .I: return "Camera start"
        case .B: return "Call with video chat mode"
        case .C: return "Engine with voice processing"
        case .D: return "Processing bypassed"
        case .E: return "Separate player"
        }
    }

    func comparison(_ row: EchoResult) -> String {
        if self == .D { return "Unprocessed baseline" }
        guard let erle = row.overall?.erle else { return "Waiting for baseline" }
        let db = Int(erle.rounded())
        if db == 0 { return "Same level as unprocessed" }
        return "\(abs(db)) dB \(db > 0 ? "below" : "above") unprocessed"
    }
}

struct EchoDevice: Codable, Equatable {
    let variant, mode, input, output, ios: String
    let volume: Float
    let sampleRate: Double
    let channels: Int
    let activeMic, preferredMic, ducking: String?
    var ok, skipped: Bool?
    var step, error, tapFormat, playbackFormat: String?
    var inputChannels, outputChannels: Int?
    var sessionRate: Double?
    var inputAvailable: Bool?
    var timings: [String: Double]?
}

struct EchoResult: Decodable {
    struct Segment: Decodable {
        let level: Double
        let above_noise: Double
        let coherence: Double
        let erle: Double?
    }
    struct Passage: Decodable {
        let converge_s: Double?

        var label: String {
            guard let seconds = converge_s else { return "did not converge" }
            return String(format: seconds.truncatingRemainder(dividingBy: 0.5) == 0 ? "%.1f s" : "%.2f s", seconds)
        }
    }
    let overall, first, steady: Segment?
    let noise, delay_ms: Double?
    let lag_source: String?
    var passages: [Passage]?
    let device: EchoDevice?
}

enum EchoSignal {
    static let rate = 16000
    static let paragraph = "The morning train crossed the river just after nine. A few people walked along the bank while the first boats headed out towards the bay."

    // AVAudioPlayer needs a container. Wrap the exact bytes uploaded to the bridge.
    static func wav(_ pcm: Data) -> Data {
        var data = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ value: T) {
            var little = value.littleEndian
            withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
        }
        append(UInt32(36 + pcm.count))
        data.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16))
        append(UInt16(1)) // PCM
        append(UInt16(1)) // mono
        append(UInt32(rate))
        append(UInt32(rate * 2))
        append(UInt16(2))
        append(UInt16(16))
        data.append(contentsOf: "data".utf8)
        append(UInt32(pcm.count))
        data.append(pcm)
        return data
    }

    // Replace part of the leading second so speech still starts at 1 s.
    // WebRTC gets its own calibration from the bridge.
    static func local(_ reference: Data) -> Data {
        var signal = reference
        var tone = Data()
        for index in 0..<(rate * 150 / 1000) {
            var value = Int16(3276.7 * sin(Double(index) * .pi / 8)).littleEndian
            withUnsafeBytes(of: &value) { tone.append(contentsOf: $0) }
        }
        let offset = rate * 300 / 1000 * 2
        signal.replaceSubrange(offset..<(offset + tone.count), with: tone)
        return signal
    }

    static func padded(_ speech: Data) -> Data? {
        // Trim codec padding so the convergence window starts with audible speech.
        guard speech.count.isMultiple(of: 2) else { return nil }
        let samples = speech.withUnsafeBytes { raw in
            (0..<(raw.count / 2)).map { raw.loadUnaligned(fromByteOffset: 2 * $0, as: Int16.self) }
        }
        guard let start = samples.firstIndex(where: { $0.magnitude > 100 }),
              let last = samples.lastIndex(where: { $0.magnitude > 100 }),
              last - start >= 3 * rate else { return nil }
        let silence = Data(count: rate * 2)
        let phrase = speech.dropFirst(start * 2).prefix((last - start + 1) * 2)
        var trimmed = Data()
        while trimmed.count < 18 * rate {
            trimmed.append(phrase.prefix(18 * rate - trimmed.count))
        }
        return silence + trimmed + silence
    }
}

extension ParleyAPI {
    func probe(_ run: String, _ part: String, data: Data = Data()) async throws -> [String: EchoResult] {
        let (rows, _) = try await probeResponse(run, part, data: data)
        return rows
    }

    // The proxy permits only POST, including an empty POST to read results.
    func probeResponse(_ run: String, _ part: String, data: Data = Data()) async throws -> ([String: EchoResult], Double?) {
        guard let url = absolute("/api/rtc/probe/\(run)/\(part)") else { throw URLError(.badURL) }
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 15
        request.setValue(part == "results" ? "application/json" : "application/octet-stream", forHTTPHeaderField: "Content-Type")
        let (body, response) = try await session.upload(for: request, from: data)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else { throw APIError.badStatus(status) }
        let elapsed = (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "X-Probe-Speech-Ms")
        return (try JSONDecoder().decode([String: EchoResult].self, from: body), elapsed.flatMap { Double($0) })
    }
}
