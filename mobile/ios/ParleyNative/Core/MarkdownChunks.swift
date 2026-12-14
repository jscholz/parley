import Foundation

/// Cuts a long Markdown document into pieces that can each be drawn on their own, so a forty-minute transcript is
/// laid out a screen at a time instead of all at once. Cuts fall only on blank lines outside code fences, so
/// every piece is valid Markdown by itself.
enum MarkdownChunks {
    static func split(_ text: String, target: Int = 1800) -> [String] {
        var chunks: [String] = []
        var current: [Substring] = []
        var size = 0
        var fence: String?
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let trimmed = line.drop { $0 == " " }
            if let open = fence {
                if trimmed.hasPrefix(open) { fence = nil }
            } else if trimmed.hasPrefix("```") {
                fence = "```"
            } else if trimmed.hasPrefix("~~~") {
                fence = "~~~"
            }
            let blank = fence == nil && line.allSatisfy { $0 == " " || $0 == "\t" }
            if blank, size >= target {
                chunks.append(current.joined(separator: "\n"))
                current = []
                size = 0
                continue
            }
            current.append(line)
            size += line.count + 1
        }
        let rest = current.joined(separator: "\n")
        if !rest.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { chunks.append(rest) }
        return chunks
    }
}

/// Meeting transcripts carry timestamps — "**[+12:34]**" on live segments and "[12:34]" after a speaker name in the
/// final transcript. These become links (parley-seek://<seconds>) so a tap can move the audio there.
enum TranscriptSeek {
    static let scheme = "parley-seek"

    static func linkify(_ markdown: String) -> String {
        let pattern = #/\[\+?((?:\d+:)?\d{1,2}:\d{2})\](?!\()/#
        return markdown.replacing(pattern) { m in
            let label = String(m.1)
            guard let s = seconds(label) else { return String(m.0) }
            return "[\(m.0.dropFirst().dropLast())](\(scheme)://\(s))"
        }
    }

    static func seconds(_ clock: String) -> Int? {
        let parts = clock.split(separator: ":").compactMap { Int($0) }
        guard parts.count == clock.split(separator: ":").count, (2...3).contains(parts.count) else { return nil }
        return parts.reduce(0) { $0 * 60 + $1 }
    }
}
