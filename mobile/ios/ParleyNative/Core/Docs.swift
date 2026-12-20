import Foundation

/// A document on the shared shelf: something the agent showed (a file it wrote, a meeting transcript). The shelf
/// is one list for all devices: what is open on the desktop is open here.
struct ShelfDoc: Codable, Identifiable, Hashable {
    let id: String
    var title: String
    var path: String?
    var format: String
    var source: String?
    var captureId: String?
    var captureKind: String?
    var durationMS: Double?
    var isCall: Bool { captureKind == "live-call" }
    var chatId: String?
    var updatedAt: Double
    var closedAt: Double?
    /// The card for this document in a chat (the most recent one), for "Show in chat".
    var artifactId: String?
    var artifactChatId: String?

    init(id: String, title: String, path: String? = nil, format: String = "text", source: String? = nil,
         captureId: String? = nil, chatId: String? = nil, updatedAt: Double) {
        self.id = id; self.title = title; self.path = path; self.format = format; self.source = source
        self.captureId = captureId; self.chatId = chatId; self.updatedAt = updatedAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = (try? c.decode(String.self, forKey: .title)) ?? "Document"
        path = try? c.decode(String.self, forKey: .path)
        format = (try? c.decode(String.self, forKey: .format)) ?? "text"
        source = try? c.decode(String.self, forKey: .source)
        captureId = try? c.decode(String.self, forKey: .captureId)
        captureKind = try? c.decode(String.self, forKey: .captureKind)
        durationMS = try? c.decode(Double.self, forKey: .durationMS)
        chatId = try? c.decode(String.self, forKey: .chatId)
        updatedAt = (try? c.decode(Double.self, forKey: .updatedAt)) ?? 0
        closedAt = try? c.decode(Double.self, forKey: .closedAt)
        artifactId = try? c.decode(String.self, forKey: .artifactId)
        artifactChatId = try? c.decode(String.self, forKey: .artifactChatId)
        if captureKind == nil || captureId == nil {
            let fields = try? decoder.singleValueContainer().decode([String: JSONValue].self)
            captureKind = captureKind ?? fields?["capture_kind"]?.string
            captureId = captureId ?? fields?["capture_id"]?.string
        }
    }

    var isMeeting: Bool { source == "capture" && !isCall }
    var isLive: Bool { title.hasSuffix("(live)") }
    var updated: Date? { updatedAt > 0 ? Date(timeIntervalSince1970: updatedAt / 1000) : nil }

    /// What a device sends when it writes the shelf (no `closedAt`: the server works that list out).
    var wire: [String: Any] {
        var out: [String: Any] = ["id": id, "title": title, "format": format, "updatedAt": updatedAt]
        if let path { out["path"] = path }
        if let source { out["source"] = source }
        if let captureId { out["captureId"] = captureId }
        if let chatId { out["chatId"] = chatId }
        return out
    }
}

struct Shelf: Decodable, Equatable {
    var version: Int = 0
    var order: [String] = []
    var docs: [String: ShelfDoc] = [:]
    var closed: [ShelfDoc] = []

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        version = (try? c.decode(Int.self, forKey: .version)) ?? 0
        order = (try? c.decode([String].self, forKey: .order)) ?? []
        docs = (try? c.decode([String: ShelfDoc].self, forKey: .docs)) ?? [:]
        closed = (try? c.decode([ShelfDoc].self, forKey: .closed)) ?? []
        excludeCalls([])
    }

    mutating func excludeCalls(_ ids: Set<String>) {
        func isCall(_ doc: ShelfDoc) -> Bool { doc.isCall || doc.captureId.map(ids.contains) == true }
        docs = docs.filter { !isCall($0.value) }
        closed.removeAll(where: isCall)
        let retained = Set(docs.keys)
        order.removeAll { !retained.contains($0) }
    }

    enum CodingKeys: String, CodingKey { case version, order, docs, closed }

    /// Open documents in shelf order (ids the order does not list go last).
    var open: [ShelfDoc] {
        var seen = Set<String>()
        let listed = order.compactMap { id in seen.insert(id).inserted ? docs[id] : nil }
        let rest = docs.values.filter { !seen.contains($0.id) }.sorted { $0.updatedAt > $1.updatedAt }
        return listed + rest
    }

    /// The shelf with one document added (or refreshed) at the front.
    func adding(_ doc: ShelfDoc) -> Shelf {
        guard !doc.isCall else { return self }
        var next = self
        next.docs[doc.id] = doc
        next.order = [doc.id] + order.filter { $0 != doc.id }
        return next
    }

    func removing(_ id: String) -> Shelf {
        var next = self
        next.docs[id] = nil
        next.order.removeAll { $0 == id }
        return next
    }
}

/// A document's text, as the server keeps it.
struct DocContent: Equatable {
    var title: String
    var content: String
    var format: String
}

enum DocID {
    /// The id every client computes for a document: djb2 over its path, or over its title when it has no path,
    /// as lowercase hex. Must match the web app's, or the same document would appear twice on the shelf.
    static func of(path: String?, title: String) -> String {
        let trimmedPath = (path ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let key = trimmedPath.isEmpty ? "title:" + title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : trimmedPath
        var h: Int32 = 5381
        for unit in key.utf16 { h = (h &<< 5) &+ h &+ Int32(truncatingIfNeeded: unit) }
        return String(UInt32(bitPattern: h), radix: 16)
    }

    /// The shelf entry for a `doc_show` event.
    static func doc(from envelope: Envelope, now: Date = Date()) -> (doc: ShelfDoc, content: DocContent)? {
        guard envelope.type == "doc_show", let content = envelope.string("content") else { return nil }
        let title = envelope.string("title") ?? "Document"
        let path = envelope.string("path")
        let format = envelope.string("format") ?? "text"
        var doc = ShelfDoc(id: of(path: path, title: title), title: title, path: path, format: format, source: envelope.string("source"),
                           captureId: envelope.string("capture_id"), chatId: envelope.chatID.flatMap { $0.isEmpty ? nil : $0 },
                           updatedAt: envelope.number("displayed_at") ?? now.timeIntervalSince1970 * 1000)
        doc.captureKind = envelope.string("capture_kind")
        doc.durationMS = envelope.number("duration_ms")
        return (doc, DocContent(title: title, content: content, format: format))
    }
}

extension ParleyAPI {
    // Older web clients wrote captureId but no captureKind into their open tabs.
    private func visibleShelf(_ data: Data) async throws -> Shelf {
        var shelf = try JSONDecoder().decode(Shelf.self, from: data)
        guard (shelf.open + shelf.closed).contains(where: { $0.captureId != nil && $0.captureKind == nil }) else { return shelf }
        let (list, status) = await raw("GET", "captures", query: [
            URLQueryItem(name: "kind", value: "live-call"), URLQueryItem(name: "include", value: "discarded")
        ])
        if status == 200, let body = try? JSONSerialization.jsonObject(with: list) as? [String: Any],
           let rows = body["captures"] as? [[String: Any]] {
            shelf.excludeCalls(Set(rows.compactMap { $0["kind"] as? String == "live-call" ? $0["id"] as? String : nil }))
        }
        return shelf
    }

    func docShelf() async throws -> Shelf {
        let (data, status) = await raw("GET", "docs/shelf")
        guard (200..<300).contains(status) else { throw APIError.badStatus(status) }
        return try await visibleShelf(data)
    }

    /// Write the shelf. Sent with the version it was read at, the list replaces the shelf (that is how a close
    /// takes effect); if another device wrote in between, the server merges the two lists instead.
    func putShelf(_ shelf: Shelf, device: String) async throws -> Shelf {
        let open = shelf.open
        let (data, status) = await raw("PUT", "docs/shelf", json: [
            "base_version": shelf.version, "by": device, "order": open.map(\.id),
            "docs": Dictionary(uniqueKeysWithValues: open.map { ($0.id, $0.wire) }),
        ])
        guard (200..<300).contains(status) else { throw APIError.badStatus(status) }
        return try await visibleShelf(data)
    }

    /// A document's text: the server's copy of what was shown, or for a meeting, its transcript.
    func docContent(_ doc: ShelfDoc) async -> DocContent? {
        let (data, status) = await raw("GET", "docs/\(doc.id)")
        if (200..<300).contains(status), let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let content = object["content"] as? String {
            return DocContent(title: object["title"] as? String ?? doc.title, content: content, format: object["format"] as? String ?? doc.format)
        }
        if let capture = doc.captureId, let transcript = try? await captureTranscript(capture) {
            return DocContent(title: doc.title, content: transcript, format: "markdown")
        }
        return nil
    }
}
