import Foundation

extension MessageRow {
    var spoken: Bool {
        (kind == "live" || origin == "live") && (role == "assistant" || role == "user")
    }

    /// Stored rows can share a millisecond id. Keep that cursor for paging, but use the line's
    /// parley_id (the capture id for cards) when a page replaces SSE.
    var displayID: Int {
        guard spoken || artifact?.isCall == true else { return id }
        guard let key = artifact?.captureID ?? parleyID else { return id }
        return Int.min / 2 + key.hashValue % (Int.max / 4)
    }
}

// VERIFY-COMPILE: Check synthesized Codable and memberwise initialization in ParleyCoreTests.
struct LiveMetadata: Codable, Hashable {
    struct Verdict: Codable, Hashable {
        let kind: String
        let correction: String?
    }
    let version: Int
    let live_call: String
    let generation: Int
    let kind: String
    var utterance_id, reply_id, call_id, user_message_id: String?
    var request, voicedAnswer, answer: String?
    var context: [String]?
    var pictures: Int?
    var validated: Bool?
    var meeting: Bool?
    var verdict: Verdict?
    /// A delegation's answer on the call: yes, cut (cut off, not resumed) or no (never spoken). The bridge sets it once
    /// the call knows (docs/LIVE_VOICE.md §7); the full answer is the agent's written reply in the chat either way.
    var spoken: String?
    /// What the agent was given (audio-bridge live_session.py sent_parts): the request exactly as sent, preamble lines
    /// included; `context` holds the call lines as sent and `pictures` the camera frames. Absent on older rows.
    var sent_request: String?
    /// From the ask to the agent's answer, in milliseconds; arrives with the completion.
    var answered_ms: Int?
    /// Withdrawn on the call (audio-bridge live_assist.py): never spoken.
    var cancelled: Bool?
    /// The rewritten request(s) when the user changed their mind; it was withdrawn and asked again with them.
    var steered: [String]?
    /// The user_message_id of the withdrawn hand-over this one replaces.
    var restart_of: String?
    /// Exactly what was read aloud of a longer answer (accumulates across parts; includes "The rest is in the chat.").
    var spoken_part: String?
    /// True while/if part of the answer was not spoken.
    var truncated: Bool?
    /// Why a part-by-part reading stopped early: interrupted, new_utterance, muted, quiet, or a server reason.
    var read_stopped: String?

    struct Turn: Hashable {
        let call: String
        let generation: Int
        let id: String
    }

    var turn: Turn? {
        guard !live_call.isEmpty, let call_id, !call_id.isEmpty else { return nil }
        return Turn(call: live_call, generation: generation, id: call_id)
    }

    func sameCall(_ other: LiveMetadata?) -> Bool {
        !live_call.isEmpty && other?.live_call == live_call && other?.generation == generation
    }

    func sameTurn(_ other: LiveMetadata?) -> Bool {
        turn != nil && turn == other?.turn
    }
}

struct SpokenLine: Decodable {
    let row: MessageRow?

    init(from decoder: Decoder) throws {
        let fields = try? decoder.singleValueContainer().decode([String: JSONValue].self)
        guard let key = fields?["parley_id"]?.string, !key.isEmpty,
              let role = fields?["role"]?.string, role == "user" || role == "assistant",
              let text = fields?["content"]?.string else { row = nil; return }
        let time = fields?["created_at"]?.number ?? Date().timeIntervalSince1970
        guard let ms = Int(exactly: (time * 1000).rounded()) else { row = nil; return }
        var line = MessageRow(id: ms, role: role, content: text, timestamp: time, parleyID: key)
        if let c = try? decoder.container(keyedBy: MessageRow.CodingKeys.self) {
            line.liveMetadata = try? c.decode(LiveMetadata.self, forKey: .liveMetadata)
        }
        line.kind = "live"
        line.origin = "live"
        line.itemID = fields?["item_id"]?.string
        line.interrupted = fields?["interrupted"]?.bool
        row = line
    }
}

extension TranscriptMerge {
    /// Insert late finals by time without reordering ordinary rows or merging equal text.
    static func insertSpoken(_ incoming: [MessageRow], into rows: inout [MessageRow]) {
        var known = Set(rows.compactMap(\.parleyID))
        for row in incoming where row.spoken {
            guard let key = row.parleyID, known.insert(key).inserted, let date = row.date else { continue }
            let at = rows.firstIndex { ($0.date ?? .distantPast) > date } ?? rows.endIndex
            rows.insert(row, at: at)
        }
    }
}

extension MessageRow.Artifact {
    var isCall: Bool { captureKind == "live-call" }

    var callSubtitle: String {
        if live { return textOnly == true ? "Live call · text only" : "Live call · recording…" }
        var parts = ["Live call"]
        if let durationMS, durationMS > 0, let seconds = Int(exactly: (durationMS / 1000).rounded()) {
            let minutes = seconds / 60
            parts.append(minutes >= 60
                ? String(format: "%d:%02d:%02d", minutes / 60, minutes % 60, seconds % 60)
                : String(format: "%d:%02d", minutes, seconds % 60))
        }
        if textOnly == true { parts.append("text only") }
        else if let video { parts.append(video ? "with video" : "audio only") }
        return parts.joined(separator: " · ")
    }
}

/// Capture time in milliseconds, on the stitched audio's clock.
struct FrameTimeline: Decodable {
    let times: [Int]

    init(from decoder: Decoder) throws {
        struct Frame: Decodable {
            let time: Int?
            init(from decoder: Decoder) throws {
                let fields = try? decoder.singleValueContainer().decode([String: JSONValue].self)
                time = fields?["t_ms"]?.number.flatMap(Int.init(exactly:))
            }
        }
        struct List: Decodable { let frames: [Frame]? }
        let list = try? List(from: decoder)
        times = (list?.frames ?? []).compactMap(\.time).filter { $0 >= 0 }.sorted()
    }

    func sliderIndex(_ value: Double) -> Int? {
        guard !times.isEmpty, value.isFinite else { return nil }
        return Int(min(max(0, value.rounded()), Double(times.count - 1)))
    }

    func index(at seconds: Double) -> Int? {
        guard !times.isEmpty else { return nil }
        var low = 0
        var high = times.count
        while low < high {
            let mid = (low + high) / 2
            if Double(times[mid]) <= seconds * 1000 { low = mid + 1 } else { high = mid }
        }
        return max(0, low - 1)
    }
}

extension TranscriptMerge {
    static func updateCallCard(key: String, capture: [String: JSONValue], cause: String?, rows: inout [MessageRow]) {
        guard let id = capture["id"]?.string, let cause else { return }
        let index = rows.firstIndex { $0.parleyID == key || $0.artifact?.captureID == id }
        if cause == "removed" {
            if let index { rows.remove(at: index) }
            return
        }
        let title = capture["title"]?.string ?? "Live call"
        var card = index.flatMap { rows[$0].artifact }
            ?? MessageRow.Artifact(docID: "", title: title, source: "capture", captureID: id)
        card.title = title
        card.live = ["pending", "recording", "transcribing"].contains(capture["status"]?.string ?? "")
        card.captureKind = "live-call"
        card.durationMS = capture["duration_ms"]?.number
        card.textOnly = capture["text_only"]?.bool ?? card.textOnly
        card.video = (capture["frame_count"]?.number ?? 0) > 0
        if let index {
            rows[index].artifact = card
        } else if let start = capture["started_at"]?.number, let ms = Int(exactly: start.rounded()) {
            var row = MessageRow(id: ms, role: "notification", content: "", timestamp: Double(ms) / 1000, parleyID: key)
            row.kind = "artifact"
            row.artifact = card
            let at = rows.firstIndex { other in
                guard let date = other.date, let start = row.date else { return false }
                return date > start || (other.spoken && date == start)
            } ?? rows.endIndex
            rows.insert(row, at: at)
        }
    }
}

enum LiveVerdict: Hashable {
    case confirmed
    case corrected(String)
}

/// The duplex supervisor appends its instructions after the question. Keep unknown
/// formats intact as delegations, including the agent's separate reply.
struct LiveAsk: Hashable {
    var tools: [ToolStep] = []
    let request: String
    let context: [String]
    let pictures: Int
    let voicedAnswer: String?
    private(set) var reply: String?
    private(set) var verdict: LiveVerdict?

    var metadata: LiveMetadata?
    let meeting: Bool
    /// The camera frames sent, when the chat keeps them as the request's image attachments.
    var frames: [RowAttachment] = []

    init(_ text: String, attachments: Int = 0, files: [RowAttachment] = [], metadata: LiveMetadata? = nil) {
        frames = files.filter(\.isImage)
        meeting = metadata?.meeting == true || text.contains("[Meeting with other people present.")
        if let m = metadata {
            self.metadata = m
            request = m.request ?? ""
            pictures = m.pictures ?? attachments
            context = m.context ?? []
            voicedAnswer = m.kind == "check" ? m.voicedAnswer : nil
            reply = m.answer
            if m.kind == "check" {
                if m.verdict?.kind == "confirmed" { verdict = .confirmed }
                if m.verdict?.kind == "corrected", let correction = m.verdict?.correction,
                   !correction.isEmpty { verdict = .corrected(correction) }
            }
            return
        }
        let body = text.replacingOccurrences(of: #"^\s*\[voice\]\s*"#, with: "", options: .regularExpression)
        let marker = (meeting ? body.range(of: "[Request from the meeting]", options: .backwards) : nil)
            ?? body.range(of: "[Request from the live call]", options: .backwards)
        let digest = marker.map { String(body[..<$0.lowerBound]) } ?? ""
        context = digest.components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty && $0.range(of: #"^\[Live call\b"#, options: .regularExpression) == nil }

        let prompt = marker.map { String(body[$0.upperBound...]) } ?? body
        var images = 0
        var screenshots = 0
        let cleaned = prompt.split(omittingEmptySubsequences: false, whereSeparator: { $0.isNewline }).filter { line in
            let tag = line.trimmingCharacters(in: .whitespaces)
            if tag.hasPrefix("[Image attached at:"), tag.hasSuffix("]") { images += 1; return false }
            if tag == "[screenshot]" { screenshots += 1; return false }
            return true
        }.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        pictures = max(attachments, images, screenshots)

        if let phrase = cleaned.range(of: "The voice model has already answered the person:", options: .caseInsensitive) {
            let question = cleaned[..<phrase.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
            let tail = cleaned[phrase.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
            let instructions = tail.range(of: "Write two lines", options: [.backwards, .caseInsensitive])
            let quoted = tail[..<(instructions?.lowerBound ?? tail.endIndex)]
                .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ".")))
            if !question.isEmpty, quoted.count > 2, quoted.hasPrefix("\"") || quoted.hasPrefix("“"),
               quoted.hasSuffix("\"") || quoted.hasSuffix("”") {
                request = question
                voicedAnswer = String(quoted.dropFirst().dropLast())
                return
            }
        }
        request = cleaned
        voicedAnswer = nil
    }

    mutating func readDelegation(_ text: String) { reply = text }

    mutating func readVerification(_ text: String) {
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        reply = body
        verdict = nil
        guard let last = body.split(whereSeparator: { $0.isNewline }).last else { return }
        let line = last.trimmingCharacters(in: .whitespaces)
        if line.range(of: #"(?i)^confirmed[\p{P}]*$"#, options: .regularExpression) != nil {
            verdict = .confirmed
        } else if line.lowercased().hasPrefix("actually,") || line.lowercased().hasPrefix("not quite,") {
            verdict = .corrected(line)
        } else {
            return
        }
        reply = body[..<last.startIndex].trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func speechKey(_ text: String) -> String {
        text.replacingOccurrences(of: #"[“”"]"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: "’", with: "'")
            .split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
    }

    /// The expanded row, in order (same words as the web row, src/transcript/liveCall.ts liveAskSections).
    struct Sections: Equatable {
        let request: String
        /// The call lines the agent got; empty means none.
        let context: [String]
        let camera: String
        let outcome: String
        /// What was read aloud of a longer answer; nil when the row has none.
        var spoken: String? = nil
        /// Plain lines under the outcome: why reading stopped, a changed request, what it replaces.
        var notes: [String] = []
    }

    /// Why a part-by-part reading stopped, in words (web READ_STOPPED_REASON); anything else shows raw.
    static let readStoppedReason = [
        "interrupted": "you spoke over it", "new_utterance": "you said something new", "muted": "muted", "quiet": "agent set to quiet",
    ]

    private var isCheck: Bool { metadata?.kind == "check" }
    private var readStopped: String? {
        guard !isCheck, let reason = metadata?.read_stopped?.trimmingCharacters(in: .whitespaces), !reason.isEmpty else { return nil }
        return reason
    }

    /// Only part of a longer answer was read aloud (web partlySpoken); nothing spoken at all stays "not spoken".
    private var partlySpoken: String? {
        guard !isCheck, metadata?.spoken != "no" else { return nil }
        if readStopped != nil { return "reading stopped" }
        return metadata?.truncated == true ? "spoke the first part" : nil
    }

    var sections: Sections {
        let count = max(pictures, frames.count)
        var parts: [String] = []
        if let ms = metadata?.answered_ms {
            parts.append("answered in " + Self.seconds(ms))
        } else if let reply, !reply.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            parts.append("answered")
        }
        if metadata?.cancelled == true {
            parts.append("cancelled")
        } else {
            switch verdict {
            case .confirmed: parts.append("confirmed")
            case .corrected: parts.append("corrected")
            case nil:
                if let partlySpoken {
                    parts.append(partlySpoken)
                } else if let word = ["yes": "spoken", "cut": "cut off", "no": "not spoken"][metadata?.spoken ?? ""] {
                    parts.append(word)
                }
            }
        }
        let outcome = parts.joined(separator: " · ")
        let sent = metadata?.sent_request ?? ""
        var notes: [String] = []
        if let readStopped { notes.append("Reading stopped: " + (Self.readStoppedReason[readStopped] ?? readStopped)) }
        if let changed = metadata?.steered?.last(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) {
            notes.append("Changed to: " + changed.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        if let restart = metadata?.restart_of, !restart.isEmpty { notes.append("Replaces a cancelled request") }
        let spoken = isCheck ? "" : (metadata?.spoken_part ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return Sections(
            request: sent.isEmpty ? request : sent,
            context: context.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty },
            camera: count == 0 ? "None" : count == 1 ? "1 frame" : "\(count) frames",
            outcome: outcome.isEmpty ? "No answer yet" : outcome.prefix(1).uppercased() + outcome.dropFirst(),
            spoken: spoken.isEmpty ? nil : spoken,
            notes: notes)
    }

    static func seconds(_ ms: Int) -> String {
        ms < 10_000 ? String(format: "%.1f s", Double(max(0, ms)) / 1000) : "\(Int((Double(ms) / 1000).rounded())) s"
    }

    func summary() -> String {
        let text = voicedAnswer == nil ? "Asked the agent: \(request)" : "\(agentRoleLabel()) checked: \(request)"
        // Same words as the web row (src/transcript/liveCall.ts liveAskSummary).
        if metadata?.cancelled == true { return text + " · cancelled" }
        guard voicedAnswer == nil,
              let note = partlySpoken ?? ["no": "not spoken", "cut": "cut off"][metadata?.spoken ?? ""] else { return text }
        return text + " · " + note
    }
}

/// The capture supplies playback state and /lines supplies speech in seek order.
struct CallRecording {
    struct Line: Equatable {
        let seconds: Int
        let speaker: String
        let text: String
    }
    let lines: [Line]
    let live: Bool
    let textOnly: Bool
    let duration: Double?

    init(metadata: Data, lines: Data) throws {
        struct Metadata: Decodable { let capture: Capture }
        struct Speech: Decodable {
            enum Role: String, Decodable { case user, assistant }
            let role: Role
            let text: String
            let t_ms: Int
            let interrupted: Bool?
        }
        struct Response: Decodable { let lines: [Speech] }

        let decoder = JSONDecoder()
        let capture = try decoder.decode(Metadata.self, from: metadata).capture
        live = capture.isLive || capture.status == "transcribing"
        textOnly = capture.textOnly == true
        duration = capture.durationMs.map { $0 / 1000 }
        self.lines = try decoder.decode(Response.self, from: lines).lines.map { line in
            Line(seconds: line.t_ms / 1000, speaker: line.role == .user ? "You" : agentRoleLabel(),
                 text: line.text + (line.interrupted == true ? " (cut off)" : ""))
        }
    }
}

extension TranscriptItem {
    /// A queued line upload can arrive after the turn it triggered.
    /// Keep disclosure and verdict with that voice, even during reveal.
    static func placeHandovers(_ items: inout [TranscriptItem], full: [Int: String] = [:]) {
        let asks = items.compactMap { item -> Int? in
            if case .liveAsk(let id, _) = item { return id }
            return nil
        }
        for id in asks {
            guard let index = items.firstIndex(where: { $0.id == id }),
                  case .liveAsk(_, let ask) = items[index] else { continue }
            if let meta = ask.metadata {
                guard let at = items.firstIndex(where: { item in
                    guard case .spoken(let message, let role) = item,
                          let line = message.liveMetadata, meta.sameCall(line) else { return false }
                    if let reply = meta.reply_id {
                        return role == "assistant" && reply == line.reply_id &&
                            (meta.utterance_id == nil || meta.utterance_id == line.utterance_id)
                    }
                    return role == "user" && meta.utterance_id != nil && meta.utterance_id == line.utterance_id
                }), case .spoken(var message, let role) = items[at] else { continue }
                if meta.reply_id != nil, let mark = ask.verdict { message.verdict = mark }
                items[at] = .spoken(message, role: role)
                let activity = items.remove(at: index)
                items.insert(activity, at: at > index ? at : at + 1)
                continue
            }
            let digest = ask.context.last { $0.hasPrefix("Voice: ") }.map { String($0.dropFirst(7)) }
            let quote = LiveAsk.speechKey(ask.voicedAnswer ?? digest ?? "")
            var target: Int?
            var nearest: Int?
            func boundary(_ item: TranscriptItem) -> Bool {
                switch item {
                case .user, .liveAsk: return true
                case .artifact(_, _, let card, _): return card.isCall
                default: return false
                }
            }
            for i in items.indices.prefix(index).reversed() {
                if boundary(items[i]) { break }
                guard case .spoken(let voice, "assistant") = items[i] else { continue }
                if nearest == nil { nearest = i }
                if LiveAsk.speechKey(full[voice.id] ?? voice.text) == quote { target = i; break }
            }
            if target == nil && !quote.isEmpty {
                for i in items.indices.dropFirst(index + 1) {
                    if boundary(items[i]) { break }
                    guard case .spoken(let voice, "assistant") = items[i] else { continue }
                    if LiveAsk.speechKey(full[voice.id] ?? voice.text) == quote { target = i; break }
                }
            }
            guard let at = target ?? nearest, case .spoken(var voice, let role) = items[at] else { continue }
            if let verdict = ask.verdict { voice.verdict = verdict }
            if at > index {
                items.remove(at: at)
                items.insert(.spoken(voice, role: role), at: index)
            } else {
                items[at] = .spoken(voice, role: role)
                let row = items.remove(at: index)
                items.insert(row, at: at + 1)
            }
        }
    }
}
