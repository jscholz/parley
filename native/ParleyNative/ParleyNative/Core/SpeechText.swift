import Foundation

/// Preparing a reply to be read aloud: the same cleaning and chunking the web client does (`tts.ts`), so the two
/// sound alike and each request to `/tts` stays under its 2,000-character limit.
enum SpeechText {
    /// The server sends speech at roughly the speed it is spoken, so a piece takes about half its spoken length to
    /// arrive. The opening piece is kept to about one short sentence so reading starts within a couple of seconds.
    static let firstChunkMax = 90
    static let chunkTarget = 260
    static let chunkMax = 360
    static let maxReplyCharacters = 6000

    /// Markdown, links and emoji removed; whitespace collapsed; cut to a sane length.
    static func clean(_ text: String) -> String {
        var t = text
        func sub(_ pattern: String, _ template: String, _ options: NSRegularExpression.Options = []) {
            guard let regex = try? NSRegularExpression(pattern: pattern, options: options) else { return }
            t = regex.stringByReplacingMatches(in: t, range: NSRange(t.startIndex..., in: t), withTemplate: template)
        }
        sub(#"^\[[A-Za-z0-9_\- ]+\]\s*"#, "")
        sub(#"```[\s\S]*?```"#, "[code block]")
        sub(#"`([^`]+)`"#, "$1")
        sub(#"\*\*([^*]+)\*\*"#, "$1")
        sub(#"(^|[\s(])\*([^*\n]+)\*(?=[\s.,!?)]|$)"#, "$1$2", [.anchorsMatchLines])
        sub(#"(^|[\s(])_([^_\n]+)_(?=[\s.,!?)]|$)"#, "$1$2", [.anchorsMatchLines])
        sub(#"\[([^\]]+)\]\((https?://[^)\s]+)\)"#, "$1")                 // [label](url) reads as its label
        sub(#"^[\s]*[-*•]\s+"#, "", [.anchorsMatchLines])
        sub(#"^#+\s+"#, "", [.anchorsMatchLines])
        sub(#"https?://[^\s<)\]"']+"#, "(link)")
        t = String(String.UnicodeScalarView(t.unicodeScalars.filter { scalar in
            let v = scalar.value
            return !((0x1F300...0x1FAFF).contains(v) || (0x2600...0x27BF).contains(v) || (0xFE00...0xFE0F).contains(v)
                || v == 0x200D || v == 0x20E3 || (0xE0020...0xE007F).contains(v))
        }))
        t = t.replacingOccurrences(of: "*", with: "")
        sub(#"^[#\-\s]+$"#, "", [.anchorsMatchLines])
        sub(#"\s+"#, " ")
        return String(t.trimmingCharacters(in: .whitespaces).prefix(maxReplyCharacters))
    }

    /// Cleaned text cut at sentence ends into pieces of about `chunkTarget` characters. A sentence longer than
    /// `chunkMax` is cut at a space. Never empty pieces, never mid-word.
    static func chunks(_ text: String) -> [String] {
        let t = text.trimmingCharacters(in: .whitespaces)
        guard !t.isEmpty else { return [] }
        // Sentences: split after . ! ? (and closing quotes/brackets) followed by a space.
        var sentences: [String] = []
        var current = ""
        let characters = Array(t)
        for (i, ch) in characters.enumerated() {
            current.append(ch)
            let next = i + 1 < characters.count ? characters[i + 1] : nil
            if ".!?".contains(ch), next == " " || next == nil {
                sentences.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
            }
        }
        if !current.trimmingCharacters(in: .whitespaces).isEmpty { sentences.append(current.trimmingCharacters(in: .whitespaces)) }

        var out: [String] = []
        // A short opening piece: the first sentence, or its first few words if it is long.
        if let first = sentences.first, !first.isEmpty {
            if first.count <= firstChunkMax {
                out.append(first)
                sentences.removeFirst()
            } else {
                let head = first.prefix(firstChunkMax)
                if let cut = head.lastIndex(of: " ") {
                    out.append(String(first[..<cut]).trimmingCharacters(in: .whitespaces))
                    sentences[0] = String(first[cut...]).trimmingCharacters(in: .whitespaces)
                }
            }
        }
        var piece = ""
        func flush() { if !piece.isEmpty { out.append(piece); piece = "" } }
        for var sentence in sentences where !sentence.isEmpty {
            while sentence.count > chunkMax {                 // one very long sentence: cut at the last space that fits
                flush()
                let head = sentence.prefix(chunkMax)
                let cut = head.lastIndex(of: " ") ?? head.endIndex
                out.append(String(sentence[..<cut]).trimmingCharacters(in: .whitespaces))
                sentence = String(sentence[cut...]).trimmingCharacters(in: .whitespaces)
            }
            if piece.isEmpty {
                piece = sentence
            } else if piece.count + 1 + sentence.count <= chunkTarget {
                piece += " " + sentence
            } else {
                flush()
                piece = sentence
            }
        }
        flush()
        return out.filter { !$0.isEmpty }
    }
}
