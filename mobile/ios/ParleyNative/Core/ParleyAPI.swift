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

    /// Newest `limit` rows; or the rows before `before`; or after `after`; or a window around one message
    /// (`around` takes a message's `parley_id` or row id). Rows come in display order.
    func messages(chat: String, before: Int? = nil, after: Int? = nil, around: String? = nil, limit: Int = 100) async throws -> MessagePage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { query.append(URLQueryItem(name: "before", value: String(before))) }
        if let after { query.append(URLQueryItem(name: "after", value: String(after))) }
        if let around { query.append(URLQueryItem(name: "around", value: around)) }
        // Chat ids contain ':' — legal in a path segment, but keep it one segment whatever the id holds.
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))
        let segment = chat.addingPercentEncoding(withAllowedCharacters: allowed) ?? chat
        return try await get(MessagePage.self, endpoint("sessions/\(segment)/messages", query: query))
    }

    /// Files up to this size travel inside the message; larger ones are uploaded first.
    static let inlineLimit = 5 * 1024 * 1024

    /// Which optional feature families this server's agent offers ("jobs", "usage", "skills", …), from `/config`.
    /// Empty when unknown, in which case callers show everything and let each screen report what it finds.
    func features() async -> Set<String> {
        var parts = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        let root = parts.percentEncodedPath.hasSuffix("/") ? String(parts.percentEncodedPath.dropLast()) : parts.percentEncodedPath
        parts.percentEncodedPath = root + "/config"
        guard let url = parts.url, let (data, _) = try? await session.data(from: url),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let agent = object["agent"] as? [String: Any], let capabilities = agent["capabilities"] as? [String: Any],
              let extensions = capabilities["extensions"] as? [String] else { return [] }
        return Set(extensions)
    }

    /// Hand one user message to the agent. The server answers as soon as it is queued; the reply arrives on the stream.
    func send(chat: String, text: String, messageID: String, attachments: [OutgoingAttachment] = [], voice: Bool = false) async throws {
        var items: [[String: Any]] = []
        for file in attachments {
            var item: [String: Any] = ["type": file.kind, "mimeType": file.mimeType, "fileName": file.fileName]
            if file.data.count <= Self.inlineLimit {
                item["content"] = "data:\(file.mimeType);base64," + file.data.base64EncodedString()
            } else {
                item["uploadId"] = try await upload(file)
            }
            items.append(item)
        }
        var body: [String: Any] = ["chat_id": chat, "text": text, "user_message_id": messageID]
        if !items.isEmpty { body["attachments"] = items }
        if voice { body["voice"] = true }      // "this text was dictated": the agent reads speech-to-text slips charitably
        _ = try await call("POST", "messages", json: body, timeout: 120)
    }

    private func upload(_ file: OutgoingAttachment) async throws -> String {
        var request = URLRequest(url: endpoint("upload", query: []))
        request.httpMethod = "POST"
        request.timeoutInterval = 300
        request.setValue(file.mimeType, forHTTPHeaderField: "Content-Type")
        let (data, response) = try await session.upload(for: request, from: file.data)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) { throw APIError.badStatus(http.statusCode) }
        guard let id = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["upload_id"] as? String else {
            throw APIError.badStatus(0)
        }
        return id
    }

    // MARK: Audio

    enum AudioError: LocalizedError {
        case transcription(String)
        var errorDescription: String? {
            switch self { case .transcription(let reason): return reason }
        }
    }

    private func rootEndpoint(_ path: String, query: [URLQueryItem] = []) -> URL {
        var parts = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        let root = parts.percentEncodedPath.hasSuffix("/") ? String(parts.percentEncodedPath.dropLast()) : parts.percentEncodedPath
        parts.percentEncodedPath = root + "/" + path
        parts.queryItems = query.isEmpty ? nil : query
        return parts.url!
    }

    /// A recorded clip → its words. The body is the raw audio; `keyterms` are names worth getting right.
    func transcribe(_ audio: Data, mimeType: String, keyterms: [String] = []) async throws -> String {
        var request = URLRequest(url: rootEndpoint("transcribe", query: keyterms.prefix(60).map { URLQueryItem(name: "keyterms", value: $0) }))
        request.httpMethod = "POST"
        request.timeoutInterval = 130
        request.setValue(mimeType, forHTTPHeaderField: "Content-Type")
        let (data, _) = try await session.upload(for: request, from: audio)
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        guard object?["ok"] as? Bool == true, let transcript = object?["transcript"] as? String else {
            throw AudioError.transcription(object?["error"] as? String ?? "The server could not transcribe the recording.")
        }
        return transcript.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Text (at most 2,000 characters) → MP3 audio in the given voice.
    func speech(for text: String, voice: String) async throws -> Data {
        var request = URLRequest(url: rootEndpoint("tts"))
        request.httpMethod = "POST"
        request.timeoutInterval = 60
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: ["text": text, "model": voice])
        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) { throw APIError.badStatus(http.statusCode) }
        return data
    }

    /// The request `speech(for:voice:)` makes, for callers that want to read the audio as it downloads.
    func speechRequest(for text: String, voice: String) -> URLRequest {
        var request = URLRequest(url: rootEndpoint("tts"))
        request.httpMethod = "POST"
        request.timeoutInterval = 60
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["text": text, "model": voice])
        return request
    }

    /// One saved reply read aloud by the server as a single MP3 stream (it prepares the text, synthesizes ahead and
    /// keeps the result, so a second request is served whole and at once).
    func savedSpeechRequest(chat: String, message: String, voice: String) -> URLRequest {
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))
        let path = [chat, message].map { $0.addingPercentEncoding(withAllowedCharacters: allowed) ?? $0 }.joined(separator: "/")
        var request = URLRequest(url: endpoint("speech/" + path, query: [URLQueryItem(name: "voice", value: voice)]))
        request.timeoutInterval = 60
        return request
    }

    /// The synced settings audio needs: the reading voice and the vocabulary hints for transcription.
    /// nil when the server could not be read.
    func audioSettings() async -> (voice: String, keyterms: [String], transcription: Bool, twoPass: Bool, legacyStyle: CallStyle, serverVoice: Bool, sensitivity: Int, voices: [String: String])? {
        guard let settings = try? await prefs() else { return nil }
        // AppShell observes this display cache on launch, foreground and settings dismissal.
        if let name = settings["agentName"] as? String {
            UserDefaults.standard.set(name, forKey: "agentName")
        }
        let voice = (settings["voice"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "aura-2-thalia-en"
        let threshold = settings["bargeVadThreshold"] as? Double ?? 0.5
        let sensitivity = settings["bargeIn"] as? Bool == false ? 0 : Int(((1 - min(1, max(0, threshold))) * 20).rounded()) * 5
        let realtime = settings["liveVoice"] as? Bool == true
        let transcription = (settings["realtime"] as? Bool) ?? (settings["dictateRealtime"] as? Bool) ?? true
        return (voice, settings["stt_keyterms"] as? [String] ?? [], transcription,
                settings["dictationTwoPass"] as? Bool ?? true, realtime ? .realtime : .turnBased,
                settings["tts"] as? Bool != false && settings["ttsEngine"] as? String != "local", sensitivity,
                settings["ttsVoices"] as? [String: String] ?? [:])
    }

    /// Full-text search across every chat, on the server (the same search the web app uses).
    func search(_ query: String, limit: Int = 30) async throws -> SearchResults {
        SearchResults.parse(try await call("GET", "search", query: [URLQueryItem(name: "q", value: query), URLQueryItem(name: "limit", value: String(limit))]))
    }

    /// Unsent composer text per chat, shared by all devices. Empty text is a deliberate "cleared".
    func drafts() async -> [String: (text: String, updatedAt: Double)] {
        guard let data = try? await call("GET", "drafts"),
              let rows = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["drafts"] as? [String: [String: Any]] else { return [:] }
        return rows.compactMapValues { row in
            guard let text = row["text"] as? String else { return nil }
            return (text, (row["updatedAt"] as? NSNumber)?.doubleValue ?? 0)
        }
    }

    /// Save a chat's draft for the other devices. The newest edit wins on the server.
    func saveDraft(chat: String, text: String, device: String) async {
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/:"))
        let segment = chat.addingPercentEncoding(withAllowedCharacters: allowed) ?? chat
        _ = try? await call("PUT", "drafts/\(segment)", json: ["text": text, "updatedAt": Int(Date().timeIntervalSince1970 * 1000), "by": device])
    }

    /// Chats that have a meeting recording.
    func meetingChats() async -> Set<String> {
        guard let data = try? await call("GET", "captures", query: [URLQueryItem(name: "limit", value: "500")]),
              let captures = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["captures"] as? [[String: Any]] else { return [] }
        return Set(captures.compactMap { $0["kind"] as? String == "live-call" ? nil : $0["linked_chat"] as? String })
    }

    // MARK: Tasks, usage, skills, settings

    func jobs() async throws -> [Job] {
        try JSONDecoder().decode(JobList.self, from: try await call("GET", "jobs")).data
    }

    /// Pause (false) or resume (true) a job. Returns the job as it now is.
    func setJob(_ id: String, enabled: Bool) async throws -> Job {
        try JSONDecoder().decode(Job.self, from: try await call("POST", "jobs/\(id)", json: ["enabled": enabled]))
    }

    /// Run a job now, outside its schedule.
    func runJob(_ id: String) async throws -> Job {
        try JSONDecoder().decode(Job.self, from: try await call("POST", "jobs/\(id)/run", json: [:], timeout: 30))
    }

    /// The jobs plus the choices their pickers offer.
    func jobList() async throws -> JobList {
        try JSONDecoder().decode(JobList.self, from: try await call("GET", "jobs"))
    }

    /// Change a job: any of enabled, deliver, model. Returns the job as it now is.
    func updateJob(_ id: String, _ change: [String: Any]) async throws -> Job {
        try JSONDecoder().decode(Job.self, from: try await call("POST", "jobs/\(pathPart(id))", json: change))
    }

    func deleteJob(_ id: String) async throws {
        _ = try await call("DELETE", "jobs/\(pathPart(id))")
    }

    func jobRuns(_ id: String, limit: Int = 20) async throws -> [JobRun] {
        struct List: Decodable { let data: [JobRun] }
        return try JSONDecoder().decode(List.self, from: try await call("GET", "jobs/\(pathPart(id))/runs", query: [URLQueryItem(name: "limit", value: String(limit))])).data
    }

    // MARK: Agent files (memory, skills)

    /// The agent's memory files, or nil when it has none.
    func memoryFiles() async throws -> [AgentFile]? {
        let (data, status) = await raw("GET", "memory")
        if status == 404 { return nil }
        guard (200..<300).contains(status) else { throw APIError.badStatus(status) }
        struct List: Decodable { let data: [AgentFile] }
        return try JSONDecoder().decode(List.self, from: data).data
    }

    /// One memory file (kind "memory", by id) or a skill's SKILL.md (kind "skill", by name), with its content and hash.
    func agentFile(kind: String, id: String) async throws -> AgentFile {
        let data = kind == "memory" ? try await call("GET", "memory/\(pathPart(id))")
                                    : try await call("GET", "skills/file", query: [URLQueryItem(name: "name", value: id)])
        return try JSONDecoder().decode(AgentFile.self, from: data)
    }

    enum SaveFileError: Error { case changedMeanwhile, readOnly, failed(Int) }

    /// Save a file over the version with `baseHash`. Refused (changedMeanwhile) when it changed since.
    func saveAgentFile(kind: String, id: String, content: String, baseHash: String) async throws -> AgentFile {
        let path = kind == "memory" ? "memory/\(pathPart(id))" : "skills/file"
        let query = kind == "memory" ? [] : [URLQueryItem(name: "name", value: id)]
        let (data, status) = await raw("PUT", path, query: query, json: ["content": content, "base_hash": baseHash], timeout: 30)
        switch status {
        case 200..<300: return try JSONDecoder().decode(AgentFile.self, from: data)
        case 409: throw SaveFileError.changedMeanwhile
        case 403: throw SaveFileError.readOnly
        default: throw SaveFileError.failed(status)
        }
    }

    // MARK: Storage

    func setStoragePolicy(_ policy: StorageReport.Policy) async throws {
        _ = try await call("PUT", "storage/policy", json: [
            "captureAudioTtlDays": policy.captureAudioTtlDays, "uploadsTtlDays": policy.uploadsTtlDays,
            "maxTotalMb": policy.maxTotalMb, "autoSweep": policy.autoSweep,
        ])
    }

    /// Run the cleanup now under the current policy. Returns the bytes freed.
    func sweepStorage() async throws -> Double {
        let object = try JSONSerialization.jsonObject(with: try await call("POST", "storage/sweep", json: [:], timeout: 120)) as? [String: Any]
        return ((object?["result"] as? [String: Any])?["bytesFreed"] as? Double) ?? 0
    }

    /// Delete one category's files older than `days` (0 = all). Returns the bytes freed.
    func purgeStorage(category: String, olderThanDays days: Int) async throws -> Double {
        let object = try JSONSerialization.jsonObject(with: try await call("POST", "storage/purge", json: ["category": category, "olderThanDays": days], timeout: 120)) as? [String: Any]
        return ((object?["result"] as? [String: Any])?["bytesFreed"] as? Double) ?? 0
    }

    // MARK: Integrations catalog

    func healthCatalog() async throws -> [CatalogEntry]? {
        let (data, status) = await raw("GET", "health/catalog")
        if status == 404 { return nil }
        guard (200..<300).contains(status) else { throw APIError.badStatus(status) }
        struct List: Decodable { let data: [CatalogEntry] }
        return try JSONDecoder().decode(List.self, from: data).data
    }

    func addFromCatalog(_ provider: String, env: [String: String]) async throws -> HealthFlow {
        try JSONDecoder().decode(HealthFlow.self, from: try await call("POST", "health/catalog/\(pathPart(provider))/add",
                                                                    json: ["env": env, "origin": origin], timeout: 120))
    }

    var origin: String { "\(base.scheme ?? "https")://\(base.host ?? "")" + (base.port.map { ":\($0)" } ?? "") }

    func usage(days: Int) async throws -> UsageReport {
        try JSONDecoder().decode(UsageReport.self, from: try await call("GET", "usage", query: [URLQueryItem(name: "days", value: String(days))]))
    }

    func skills() async throws -> [Skill] {
        struct List: Decodable { let data: [Skill] }
        return try JSONDecoder().decode(List.self, from: try await call("GET", "skills")).data
    }

    /// The agent's settings rows. Which rows exist is the agent's decision.
    func settingsSchema() async throws -> [SettingDef] {
        struct List: Decodable { let data: [SettingDef] }
        return try JSONDecoder().decode(List.self, from: try await call("GET", "settings/schema")).data
    }

    /// Write one settings row. Returns the row as the agent now has it.
    func setSetting(_ id: String, value: JSONValue) async throws -> SettingDef {
        try JSONDecoder().decode(SettingDef.self, from: try await call("POST", "settings/\(id)", json: ["value": value.plain]))
    }

    func health() async throws -> [HealthItem] {
        struct List: Decodable { let data: [HealthItem] }
        return try JSONDecoder().decode(List.self, from: try await call("GET", "health")).data
    }

    /// Re-run one check or test one integration now (may take minutes). Returns the item as it now stands.
    func runHealth(_ id: String) async throws -> HealthItem {
        try JSONDecoder().decode(HealthItem.self, from: try await call("POST", "health/\(pathPart(id))/run", json: [:], timeout: 330))
    }

    /// Start one of an integration's actions (connect, remove…). `origin` is where a sign-in comes back to.
    func healthAction(_ id: String, _ action: String) async throws -> HealthFlow {
        return try JSONDecoder().decode(HealthFlow.self, from: try await call("POST", "health/\(pathPart(id))/actions/\(pathPart(action))",
                                                                           json: ["origin": origin], timeout: 60))
    }

    func healthFlow(_ flowID: String) async throws -> HealthFlow {
        try JSONDecoder().decode(HealthFlow.self, from: try await call("GET", "health/flows/\(pathPart(flowID))"))
    }

    func cancelHealthFlow(_ flowID: String) async {
        _ = await raw("POST", "health/flows/\(pathPart(flowID))/cancel")
    }

    func callRecording(_ id: String) async -> CallRecording? {
        let path = "captures/\(pathPart(id))"
        async let metadata = call("GET", path)
        async let lines = call("GET", "\(path)/lines")
        return try? await CallRecording(metadata: metadata, lines: lines)
    }

    func callFrames(_ id: String) async -> FrameTimeline? {
        let (data, status) = await raw("GET", "captures/\(pathPart(id))/frames")
        guard status == 200 else { return nil }
        return try? JSONDecoder().decode(FrameTimeline.self, from: data)
    }

    func frameURL(_ id: String, milliseconds: Int) -> URL {
        endpoint("captures/\(pathPart(id))/frames/\(milliseconds).jpg", query: [])
    }

    private func pathPart(_ s: String) -> String {
        s.addingPercentEncoding(withAllowedCharacters: CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))) ?? s
    }

    func storage() async throws -> StorageReport {
        try JSONDecoder().decode(StorageReport.self, from: try await call("GET", "storage"))
    }

    /// The synced settings (parley.db user_settings, shared with the web app), one value per key.
    func prefs() async throws -> [String: Any] {
        let data = try await call("GET", "prefs")
        guard var settings = (try JSONSerialization.jsonObject(with: data) as? [String: Any])?["settings"] as? [String: Any] else {
            throw URLError(.cannotParseResponse)
        }
        if settings["agentName"] == nil, let config = try? await call("GET", "config"),
           let object = try? JSONSerialization.jsonObject(with: config) as? [String: Any],
           let seed = (object["settings"] as? [String: Any])?["agentName"] as? String {
            settings["agentName"] = seed
            try? await setPref("agentName", seed)
        }
        return settings
    }

    /// Write one synced setting, last write wins (as the web app does for these keys).
    func setPref(_ key: String, _ value: Any) async throws {
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))
        _ = try await call("PUT", "prefs/" + (key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key), json: ["value": value])
    }

    /// Push preferences kept by the server: quiet hours and the per-kind switches.
    func notificationPrefs() async throws -> [String: Any] {
        try JSONSerialization.jsonObject(with: try await call("GET", "notifications/preferences")) as? [String: Any] ?? [:]
    }

    /// Partial update: only the keys sent change (`kinds` merges per kind).
    func setNotificationPrefs(_ update: [String: Any]) async throws {
        _ = try await call("POST", "notifications/preferences", json: update)
    }

    /// The vocabulary hints for transcription, with the stamp needed to save a change without clobbering another device's.
    func keyterms() async throws -> (terms: [String], updatedAt: Any?) {
        let data = try await call("GET", "prefs/stt_keyterms")
        let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
        return (object["value"] as? [String] ?? [], object["updated_at"])
    }

    func setKeyterms(_ terms: [String], baseUpdatedAt: Any?) async throws {
        var body: [String: Any] = ["value": terms]
        if let baseUpdatedAt, !(baseUpdatedAt is NSNull) { body["base_updated_at"] = baseUpdatedAt }
        _ = try await call("PUT", "prefs/stt_keyterms", json: body)
    }

    // MARK: Chat list state

    /// Pinned chat ids, top first. Stored server-side as one synced setting holding a JSON array.
    func pinnedChats() async throws -> [String] {
        let data = try await call("GET", "prefs")
        guard let settings = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["settings"] as? [String: Any],
              let raw = settings["pinnedSessions"] as? String, let list = try? JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String]
        else { return [] }
        return list
    }

    func setPinnedChats(_ ids: [String]) async throws {
        let value = ids.isEmpty ? "" : String(data: try JSONSerialization.data(withJSONObject: ids), encoding: .utf8) ?? ""
        _ = try await call("PUT", "prefs/pinnedSessions", json: ["value": value])
    }

    func unreadChats() async throws -> [UnreadChat] {
        struct Response: Decodable { let chats: [UnreadChat] }
        return try JSONDecoder().decode(Response.self, from: try await call("GET", "notifications/unread")).chats
    }

    /// The chat was opened or is being read: move its read pointer to now.
    func markSeen(chat: String) async {
        _ = try? await call("POST", "notifications/seen", json: ["chat_id": chat])
    }

    /// Mark a chat unread, optionally from a given message's time.
    func markUnread(chat: String, from date: Date? = nil) async throws {
        var body: [String: Any] = ["chat_id": chat, "marked": true]
        if let date { body["from_ts"] = Int(date.timeIntervalSince1970) }
        _ = try await call("POST", "notifications/mark", json: body)
    }

    /// Tell the server which chat is on screen, so it does not also push a notification for it. The server forgets
    /// after 10 s, so this is repeated while a chat stays in view.
    // VERIFY-COMPILE: background reports release the same viewer without a chat ID.
    static func visibilityBody(viewerID: String, visible: Bool, chat: String?) -> [String: String] {
        var body = ["viewer_id": viewerID, "state": visible ? "visible" : "hidden"]
        if let chat { body["chat_id"] = chat }
        return body
    }

    func reportVisibility(viewerID: String, visible: Bool, chat: String?) async {
        let body = Self.visibilityBody(viewerID: viewerID, visible: visible, chat: chat)
        _ = try? await call("POST", "notifications/visibility", json: body)
    }

    private func chatPath(_ chat: String) -> String {
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))
        return "sessions/" + (chat.addingPercentEncoding(withAllowedCharacters: allowed) ?? chat)
    }

    func renameChat(_ chat: String, title: String) async throws {
        _ = try await call("PATCH", chatPath(chat), json: ["title": title])
    }

    func meetingCount(_ chat: String) async throws -> Int {
        struct Count: Decodable { let meeting_count: Int }
        let url = endpoint("sessions", query: [URLQueryItem(name: "meeting_count_for", value: chat)])
        return try await get(Count.self, url).meeting_count
    }

    /// Deletes the chat on the server for every device. Cannot be undone.
    func deleteChat(_ chat: String) async throws {
        _ = try await call("DELETE", chatPath(chat))
    }

    /// Register this device for push. `bundleID` tells the server which app the token belongs to, so it is sent on
    /// that app's topic (the Capacitor app and this one share the server).
    func subscribePush(token: String, bundleID: String) async -> Bool {
        var body: [String: Any] = ["platform": "ios", "token": token, "userAgent": "ParleyNative"]
        if !bundleID.isEmpty { body["bundle_id"] = bundleID }
        return (try? await call("POST", "notifications/subscribe-native", json: body)) != nil
    }

    func unsubscribePush(token: String) async {
        _ = try? await call("POST", "notifications/unsubscribe-native", json: ["token": token])
    }

    // MARK: Pinned messages

    /// Pinned messages, newest pin first: one chat's, or with `chat` nil every chat's (pins are shared by all devices).
    func pinnedMessages(chat: String?) async throws -> [PinnedMessage] {
        let data = try await call("GET", "pins", query: chat.map { [URLQueryItem(name: "chat_id", value: $0)] } ?? [])
        let pins = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["pins"] as? [[String: Any]] ?? []
        return pins.compactMap { pin in
            guard let key = pin["msgId"] as? String else { return nil }
            let ms = (pin["timestamp"] as? NSNumber)?.doubleValue
            return PinnedMessage(chatID: pin["chatId"] as? String ?? chat ?? "", key: key, role: pin["role"] as? String ?? "assistant",
                                 text: pin["text"] as? String ?? "", date: ms.map { Date(timeIntervalSince1970: $0 < 1e12 ? $0 : $0 / 1000) },
                                 pinnedAt: (pin["pinnedAt"] as? NSNumber)?.doubleValue ?? 0)
        }.sorted { $0.pinnedAt > $1.pinnedAt }
    }

    func pinMessage(chat: String, key: String, role: String, text: String, date: Date?) async throws {
        _ = try await call("POST", "pins", json: [
            "chat_id": chat, "msg_id": key, "role": role, "text": String(text.prefix(16000)),
            "timestamp": Int((date ?? Date()).timeIntervalSince1970 * 1000),
        ])
    }

    func unpinMessage(chat: String, key: String) async throws {
        let allowed = CharacterSet.urlPathAllowed.subtracting(CharacterSet(charactersIn: "/"))
        let c = chat.addingPercentEncoding(withAllowedCharacters: allowed) ?? chat
        let k = key.addingPercentEncoding(withAllowedCharacters: allowed) ?? key
        _ = try await call("DELETE", "pins/\(c)/\(k)")
    }

    /// Absolute URL for a server path such as an attachment's `url`.
    func absolute(_ path: String) -> URL? {
        if path.hasPrefix("http") { return URL(string: path) }
        var parts = URLComponents(url: base, resolvingAgainstBaseURL: false)!
        let root = parts.percentEncodedPath.hasSuffix("/") ? String(parts.percentEncodedPath.dropLast()) : parts.percentEncodedPath
        parts.percentEncodedPath = root + path
        return parts.url
    }

    /// Shared by both proxy request paths, including bodyless mutations.
    func jsonRequest(_ method: String, _ path: String, query: [URLQueryItem] = [], json: [String: Any]? = nil,
                     headers: [String: String] = [:], timeout: TimeInterval = 20) throws -> URLRequest {
        var request = URLRequest(url: endpoint(path, query: query))
        request.httpMethod = method
        request.timeoutInterval = timeout
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if method != "GET" { request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        if let json { request.httpBody = try JSONSerialization.data(withJSONObject: json) }
        return request
    }

    @discardableResult
    private func call(_ method: String, _ path: String, query: [URLQueryItem] = [], json: [String: Any]? = nil, timeout: TimeInterval = 20) async throws -> Data {
        let request = try jsonRequest(method, path, query: query, json: json, timeout: timeout)
        let (data, response) = try await session.data(for: request)
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) { throw APIError.badStatus(http.statusCode) }
        return data
    }

    /// A call whose status the caller wants to read for itself: the body and the HTTP status, 0 when the server
    /// could not be reached.
    func raw(_ method: String, _ path: String, query: [URLQueryItem] = [], json: [String: Any]? = nil, headers: [String: String] = [:], timeout: TimeInterval = 20) async -> (data: Data, status: Int) {
        guard let request = try? jsonRequest(method, path, query: query, json: json, headers: headers, timeout: timeout),
              let (data, response) = try? await session.data(for: request) else { return (Data(), 0) }
        return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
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
