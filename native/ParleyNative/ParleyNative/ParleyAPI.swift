import Foundation

/// Read-only client for the Parley proxy. Stage 1 of the spike needs two calls.
struct ParleyAPI {
    let base: URL
    var session: URLSession = .shared

    enum APIError: LocalizedError {
        case badStatus(Int)
        var errorDescription: String? {
            switch self { case .badStatus(let code): return "The server answered HTTP \(code)." }
        }
    }

    func chats(limit: Int = 200) async throws -> [ChatSummary] {
        let url = endpoint("sessions", query: [URLQueryItem(name: "limit", value: String(limit))])
        return try await get(ChatListResponse.self, url).sessions
    }

    /// Newest `limit` rows, or the `limit` rows before `before`. Rows come oldest-first.
    func messages(chat: String, before: Int? = nil, limit: Int = 100) async throws -> MessagePage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { query.append(URLQueryItem(name: "before", value: String(before))) }
        // Chat ids contain ':' — legal in a path segment, but keep it one segment whatever the id holds.
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))
        let segment = chat.addingPercentEncoding(withAllowedCharacters: allowed) ?? chat
        return try await get(MessagePage.self, endpoint("sessions/\(segment)/messages", query: query))
    }

    /// The agent's display name, from the server's `/config`.
    func agentLabel() async -> String? {
        var parts = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        let root = parts.percentEncodedPath.hasSuffix("/") ? String(parts.percentEncodedPath.dropLast()) : parts.percentEncodedPath
        parts.percentEncodedPath = root + "/config"
        guard let url = parts.url, let (data, _) = try? await session.data(from: url),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return object["agentLabel"] as? String
    }

    /// Hand one user message to the agent. The server answers as soon as it is queued; the reply arrives on the stream.
    func send(chat: String, text: String, messageID: String) async throws {
        var request = URLRequest(url: endpoint("messages", query: []))
        request.httpMethod = "POST"
        request.timeoutInterval = 20
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["chat_id": chat, "text": text, "user_message_id": messageID])
        let (_, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw APIError.badStatus(http.statusCode)
        }
    }

    func endpoint(_ path: String, query: [URLQueryItem]) -> URL {
        var parts = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        let root = parts.percentEncodedPath.hasSuffix("/") ? String(parts.percentEncodedPath.dropLast()) : parts.percentEncodedPath
        parts.percentEncodedPath = root + "/api/parley/" + path
        parts.queryItems = query.isEmpty ? nil : query
        return parts.url!
    }

    private func get<T: Decodable>(_ type: T.Type, _ url: URL) async throws -> T {
        var request = URLRequest(url: url)
        request.timeoutInterval = 20
        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            throw APIError.badStatus(http.statusCode)
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}
