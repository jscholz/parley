import Foundation

func agentRoleLabel() -> String { "Agent" }

func agentName(_ configured: String? = UserDefaults.standard.string(forKey: "agentName")) -> String {
    let name = configured?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return name.isEmpty ? agentRoleLabel() : name
}

struct ReplyPart: Equatable {
    let text: String
    let locked: Bool

    static func split(_ reply: String) -> [Self] {
        var parts: [Self] = []
        var tail = reply[...]
        func append(_ value: Substring, locked: Bool) {
            let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { parts.append(Self(text: text, locked: locked)) }
        }
        while let marker = tail.range(of: #"(?i)\bPRIVATE:"#, options: .regularExpression) {
            append(tail[..<marker.lowerBound], locked: false)
            tail = tail[marker.upperBound...]
            let end = tail.firstIndex(where: { $0.isNewline }) ?? tail.endIndex
            append(tail[..<end], locked: true)
            tail = tail[end...]
        }
        append(tail, locked: false)
        return parts
    }
}

struct MeetingBubble: Identifiable {
    let id: String
    let speaker: String?
    let name: String?
    var unnamedLabel: String { speaker.map { "Speaker \($0)" } ?? "Unknown speaker" }
    let header: Bool
    let timestamp: Int?
    let draft: Bool
    let text: String
    let note: Bool
    var isAgent = false
    var paletteIndex: Int? { speaker.flatMap { Int($0) }.map { $0 % 6 } }

    private static let turn = try! NSRegularExpression(pattern:
        #"^\*\*(?:(?:([^*\n]+) \()?Speaker (\d+)\)?|(You|Me|My mic))\*\* \[([\d:]+)\]:\s*|^\*\*\[\+([\d:]+)\]\*\*\s*|^\*\*([^*\n]+) \(Agent\)\*\* \[([\d:]+)\]:\s*"#)
    private static let boundary = try! NSRegularExpression(pattern: #"(?<=[.!?…])\s+"#)

    static func parse(_ body: String, start: Date? = nil) -> [Self] {
        var rows: [Self] = []
        var minute: Int?
        var counts: [Int: Int] = [:]
        var offset = 0
        var speaker: String?, name: String?
        var draft = false
        var agent = false
        let base = Int(start?.timeIntervalSince1970 ?? 0)
        for block in body.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n\n") {
            var text = block.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { continue }
            if let match = turn.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) {
                func field(_ i: Int) -> String? { Range(match.range(at: i), in: text).map { String(text[$0]) } }
                speaker = field(2)
                agent = field(6) != nil
                name = field(1) ?? field(3) ?? field(6)
                draft = field(5) != nil
                let stamp = field(4) ?? field(5) ?? field(7) ?? ""
                offset = stamp.split(separator: ":").prefix(3)
                    .reduce(0) { $0 * 60 + min(Int($1) ?? 0, 9999) }
                text = String(text[Range(match.range, in: text)!.upperBound...])
            } else if !draft || text.hasPrefix("**[MARK ") {
                draft = false
                rows.append(Self(id: "note-\(rows.count)", speaker: nil, name: nil, header: false,
                                 timestamp: nil, draft: false, text: text, note: true))
                continue
            }
            let sentences = boundary.stringByReplacingMatches(in: text, range: NSRange(text.startIndex..., in: text),
                                                              withTemplate: "\u{1f}").components(separatedBy: "\u{1f}")
            var group = ""
            for (i, sentence) in sentences.enumerated() {
                if !group.isEmpty { group += " " }
                group += sentence
                guard i == sentences.count - 1 || i % 2 == 1 else { continue }
                let previous = rows.last
                let header = previous?.note != false || previous?.speaker != speaker || previous?.name != name || previous?.isAgent != agent
                let current = (base + offset) / 60
                // Corrections can change every word and speaker while retaining the same slot.
                let id = "\(offset)-\(counts[offset, default: 0])"
                counts[offset, default: 0] += 1
                rows.append(Self(id: id, speaker: speaker, name: name, header: header,
                                 timestamp: minute == current ? nil : offset, draft: draft, text: group, note: false, isAgent: agent))
                minute = current
                group = ""
            }
        }
        return rows
    }
}
