import Foundation
import Observation

/// One take, possibly many sockets. The tap never calls into this object.
@MainActor @Observable
final class DictationLink {
    let buffer = DictationBuffer()
    private let take = UUID().uuidString
    private var socket: URLSessionWebSocketTask?
    private var runner: Task<Void, Never>?
    private var monitor: Task<Void, Never>?
    private var downSince: Date? = Date()
    private var progress = Date()
    private var connectedOnce = false
    private var finishing = false
    private var completed = false
    private var result: String?
    private(set) var offline = false
    var onRestart: (() -> Void)?
    var onWords: ((String, Bool) -> Void)?

    func start(api: ParleyAPI, chat: String, terms: [String], twoPass: Bool) {
        monitor = Task {
            while !Task.isCancelled {
                if buffer.needsClip {
                    useClip()
                    return
                }
                if let downSince {
                    offline = Date().timeIntervalSince(downSince) >= 3
                    if Date().timeIntervalSince(progress) >= 12 {
                        socket?.cancel(with: .goingAway, reason: nil)
                    }
                } else if !finishing && Date().timeIntervalSince(progress) >= 3 {
                    offline = true
                    socket?.cancel(with: .goingAway, reason: nil)
                }
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
        runner = Task {
            var retry = MeetingRetry()
            var probe = false
            while !Task.isCancelled && !completed {
                do {
                    let ws = try await open(api)
                    try Task.checkCancellation()
                    progress = Date()
                    socket = ws
                    ws.resume()
                    // After a failed resume, offer the whole take. A surviving bridge
                    // still replies with its high-water mark, skipping all duplicates.
                    let from = probe ? 1 : buffer.resumeFrom
                    try await send(.dictation(chat: chat, take: take, terms: terms, resume: from), ws)
                    let hello = try await receive(ws)
                    guard hello.kind == .ack, let seq = hello.sequence,
                          seq >= from - 1, seq <= buffer.last else { throw VoiceProtocol.Failure.invalid }
                    if buffer.needsRestart(hello: seq, connectedBefore: connectedOnce) {
                        guard buffer.restart() else { useClip(); return }
                        onRestart?()
                    }
                    probe = false
                    buffer.acknowledge(seq)
                    connectedOnce = true
                    downSince = nil
                    offline = false
                    progress = Date()
                    retry = MeetingRetry()
                    try await stream(ws, twoPass: twoPass)
                } catch {
                    socket?.cancel(with: .goingAway, reason: nil)
                    socket = nil
                    if completed || Task.isCancelled { return }
                    probe = connectedOnce && downSince != nil
                    if downSince == nil { downSince = Date() }
                    let delay = retry.delayMilliseconds(for: .socket) ?? 4000
                    try? await Task.sleep(for: .milliseconds(delay))
                }
            }
        }
    }

    private func open(_ api: ParleyAPI) async throws -> URLSessionWebSocketTask {
        guard let endpoint = api.absolute("/api/rtc/dictation") else { throw URLError(.badURL) }
        var access = URLRequest(url: endpoint, timeoutInterval: 8)
        access.httpMethod = "POST"
        let (_, response) = try await api.session.data(for: access)
        guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
        let request = try DictationAdmission.upgrade(endpoint: endpoint, response: http)
        return api.session.webSocketTask(with: request)
    }

    private func send(_ event: VoiceProtocol, _ ws: URLSessionWebSocketTask) async throws {
        let data = try event.encode(transport: .socket)
        try await ws.send(.string(String(decoding: data, as: UTF8.self)))
    }

    private func receive(_ ws: URLSessionWebSocketTask) async throws -> VoiceProtocol {
        guard case .string(let json) = try await ws.receive(),
              let event = try VoiceProtocol.decode(Data(json.utf8), transport: .socket) else { throw VoiceProtocol.Failure.invalid }
        if event.kind == .error {
            if event.code == "take_limit" { useClip() }
            throw VoiceProtocol.Failure.invalid
        }
        return event
    }

    private func useClip() {
        offline = true
        cancel()
    }

    private func stream(_ ws: URLSessionWebSocketTask, twoPass: Bool) async throws {
        let sender = Task {
            var next = buffer.resumeFrom
            do {
                while !Task.isCancelled {
                    if buffer.needsClip { useClip(); return }
                    if let data = buffer.frame(next) {
                        try await ws.send(.data(data))
                        next += 1
                    } else if finishing {
                        try await send(.finish(twoPass: twoPass), ws)
                        return
                    } else {
                        try await Task.sleep(for: .milliseconds(15))
                    }
                }
            } catch {
                ws.cancel(with: .goingAway, reason: nil)
            }
        }
        defer { sender.cancel() }
        while !Task.isCancelled {
            let event = try await receive(ws)
            try Task.checkCancellation()
            switch event.kind {
            case .ack:
                guard let seq = event.sequence, seq <= buffer.last else { throw VoiceProtocol.Failure.invalid }
                buffer.acknowledge(seq)
                progress = Date()
            case .streamWords:
                if let text = event.text, !text.isEmpty { onWords?(text, event.isFinal == true) }
            case .dictationFinal:
                guard finishing, buffer.resumeFrom == buffer.last + 1 else { throw VoiceProtocol.Failure.invalid }
                result = event.text?.trimmingCharacters(in: .whitespacesAndNewlines)
                completed = true
                return
            default: break
            }
        }
    }

    func finish() async -> String? {
        defer { cancel() }
        guard connectedOnce, !buffer.needsClip else { return nil }
        finishing = true
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: DictationFinish.timeout)
        while !completed && !Task.isCancelled && clock.now < deadline {
            try? await Task.sleep(for: .milliseconds(20))
        }
        return result
    }

    func cancel() {
        completed = true
        onWords = nil
        onRestart = nil
        runner?.cancel()
        monitor?.cancel()
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
    }
}
