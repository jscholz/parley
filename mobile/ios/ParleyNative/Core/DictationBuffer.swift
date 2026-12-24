import Foundation

/// The audio writer is the sole producer. A socket has its own read cursor,
/// so a successful send never consumes the only copy of an unacknowledged frame.
final class DictationBuffer: @unchecked Sendable {
    private let lock = NSLock()
    private var ring: [Data] = []
    private let capacity: Int
    private var count = 0
    private var acknowledged = 0
    private var pcm = FramedPCM(sampleRate: 16000)
    private var time = 0.0

    init(capacity: Int = 10 * 60 * 50) {
        precondition(capacity > 0)
        self.capacity = capacity
    }

    private var lost = 0
    var dropped: Int { lock.withLock { lost } }
    // Mirror the bridge cutoff even if the terminal message is lost on handoff.
    static let liveLimit = 15 * 60 * 50
    var needsClip: Bool { lock.withLock { lost > 0 || count >= Self.liveLimit } }

    func needsRestart(hello: Int, connectedBefore: Bool) -> Bool {
        connectedBefore && hello == 0
    }
    var resumeFrom: Int { lock.withLock { acknowledged + 1 } }
    var last: Int { lock.withLock { count } }

    func acknowledge(_ sequence: Int) {
        lock.withLock { acknowledged = max(acknowledged, min(count, sequence)) }
    }

    /// A fresh bridge can request replay after the old take expired.
    func restart() -> Bool {
        lock.withLock {
            guard count == ring.count else { return false }
            acknowledged = 0
            return true
        }
    }

    func append(_ samples: UnsafeBufferPointer<Float>, rate: Double) {
        // Conversion stays on the writer thread, outside the ring lock.
        for packet in pcm.push(samples, rate: rate, at: time) { store(packet) }
        time += Double(samples.count) / rate
    }

    func flush() {
        if let packet = pcm.flush() { store(packet) }
    }

    private func store(_ pcm: Data) {
        lock.withLock {
            var seq = UInt32(count + 1).bigEndian
            var data = withUnsafeBytes(of: &seq) { Data($0) }
            data.append(pcm)
            if count < capacity { ring.append(data) }
            else {
                if count - capacity + 1 > acknowledged { lost += 1 }
                ring[count % capacity] = data
            }
            count += 1
        }
    }

    func frame(_ sequence: Int) -> Data? {
        lock.withLock {
            guard sequence > count - ring.count, sequence <= count else { return nil }
            return ring[(sequence - 1) % capacity]
        }
    }
}

enum DictationAdmission {
    static func upgrade(endpoint: URL, response: HTTPURLResponse) throws -> URLRequest {
        guard response.statusCode == 204,
              let header = response.value(forHTTPHeaderField: "Set-Cookie"),
              let cookie = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: endpoint)
                .first(where: { $0.name == "dictation" && !$0.value.isEmpty }),
              var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false)
        else { throw URLError(.badServerResponse) }
        parts.scheme = parts.scheme == "https" ? "wss" : "ws"
        guard let url = parts.url else { throw URLError(.badURL) }
        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpShouldHandleCookies = false
        request.setValue("dictation=\(cookie.value)", forHTTPHeaderField: "Cookie")
        return request
    }
}

/// Own the queued touch-down as well as the permission wait.
@MainActor
final class DictationStart {
    private var task: Task<Void, Never>?

    func schedule(_ start: @escaping @MainActor () async -> Void) {
        guard task == nil else { return }
        task = Task {
            guard !Task.isCancelled else { return }
            await start()
            if !Task.isCancelled { task = nil }
        }
    }

    func cancel() {
        task?.cancel()
        task = nil
    }
}

enum DictationFinish: Equatable {
    static let timeout = Duration.seconds(10)
    case ignore, replace(String), upload

    static func action(words: String?, wanted: Bool) -> Self {
        guard wanted else { return .ignore }
        guard let words, !words.isEmpty else { return .upload }
        return .replace(words)
    }
}
