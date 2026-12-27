import CoreGraphics
import Foundation

/// A GFM table cut out of a message (`MarkdownAttributed.splitTables`): the header cells and the body rows, every
/// row padded or cut to the header's column count, as GFM does. Cell text is still inline markdown.
struct MarkdownTable: Equatable {
    let header: [String]
    let rows: [[String]]

    var columns: Int { header.count }

    /// nil when the text is not a table (an image line also comes out of `splitTables` as a "table" part).
    static func parse(_ text: String) -> MarkdownTable? {
        let lines = text.components(separatedBy: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
        guard lines.count >= 2, lines[0].contains("|"),
              lines[1].range(of: #"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$"#, options: .regularExpression) != nil
        else { return nil }
        let header = cells(lines[0])
        guard !header.isEmpty else { return nil }
        let rows = lines.dropFirst(2).map { line -> [String] in
            let row = cells(line)
            return Array((row + Array(repeating: "", count: max(0, header.count - row.count))).prefix(header.count))
        }
        return MarkdownTable(header: header, rows: rows)
    }

    /// One row's cells: split on unescaped pipes, outer pipes dropped, `\|` kept as a literal pipe.
    static func cells(_ line: String) -> [String] {
        var trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("|") { trimmed.removeFirst() }
        if trimmed.hasSuffix("|"), !trimmed.hasSuffix("\\|") { trimmed.removeLast() }
        var cells: [String] = []
        var current = ""
        var escaped = false
        for ch in trimmed {
            if escaped {
                current.append(ch == "|" ? "|" : "\\\(ch)")
                escaped = false
            } else if ch == "\\" {
                escaped = true
            } else if ch == "|" {
                cells.append(current.trimmingCharacters(in: .whitespaces))
                current = ""
            } else {
                current.append(ch)
            }
        }
        if escaped { current.append("\\") }
        cells.append(current.trimmingCharacters(in: .whitespaces))
        return cells
    }
}

/// How a table fits the width it is given. Pure, so the rules are tested without drawing anything.
///
/// - Every column that fits gets its natural (one-line) width and the table is only as wide as it needs.
/// - Otherwise the table takes the whole width: short columns keep their natural width (up to `shortShare` of the
///   table and an equal share), the rest share what is left in proportion to their text and wrap; no column gets less
///   than `minReadable` (about nine characters).
/// - More than `maxWrapColumns` columns that do not fit on one line, or too little width for every column to get
///   `minReadable`, are stacked instead: each row becomes "Header: value" lines, which stay readable at any width.
enum TableLayout {
    enum Plan: Equatable {
        /// Text width of each column (cell padding not included).
        case grid([CGFloat])
        case stacked
    }

    static let maxWrapColumns = 3
    static let shortShare: CGFloat = 0.4

    /// - Parameters:
    ///   - natural: each column's widest cell, on one line.
    ///   - available: the width the table may take.
    ///   - padding: horizontal padding inside each cell, both sides together (and its hairline).
    ///   - minReadable: the narrowest a wrapping column may be.
    static func plan(natural: [CGFloat], available: CGFloat, padding: CGFloat, minReadable: CGFloat) -> Plan {
        let n = natural.count
        guard n > 0, available.isFinite, available > 0 else { return .stacked }
        let content = available - CGFloat(n) * padding
        let wanted = natural.reduce(0, +)
        if wanted <= content { return .grid(natural) }
        guard n <= maxWrapColumns, content >= CGFloat(n) * minReadable else { return .stacked }

        var widths = [CGFloat?](repeating: nil, count: n)
        var remaining = content
        // Short columns keep their natural width while it is within an equal share of what is left (and the cap).
        var changed = true
        while changed {
            changed = false
            let open = widths.indices.filter { widths[$0] == nil }
            guard open.count > 1 else { break }
            let share = min(remaining / CGFloat(open.count), content * shortShare)
            for i in open where natural[i] <= share {
                widths[i] = max(natural[i], 0)
                remaining -= widths[i]!
                changed = true
            }
        }
        // The rest wrap: each starts at its natural width up to the cap (never under minReadable), and what is left
        // over goes to the columns by how much text they still could not show.
        let open = widths.indices.filter { widths[$0] == nil }
        let base = open.map { max(minReadable, min(natural[$0], content * shortShare)) }
        let baseTotal = base.reduce(0, +)
        if baseTotal >= remaining {
            for i in open { widths[i] = remaining / CGFloat(open.count) }
        } else {
            let overflow = zip(open, base).map { max(0, natural[$0] - $1) }
            let overflowTotal = overflow.reduce(0, +)
            for (k, i) in open.enumerated() {
                let share = overflowTotal > 0 ? overflow[k] / overflowTotal : 1 / CGFloat(open.count)
                widths[i] = base[k] + (remaining - baseTotal) * share
            }
        }
        return .grid(widths.map { floor($0 ?? 0) })
    }

    /// Each row as tall as its tallest cell, plus the cell padding above and below.
    static func rowHeights(_ cellHeights: [[CGFloat]], verticalPadding: CGFloat) -> [CGFloat] {
        cellHeights.map { ($0.max() ?? 0) + verticalPadding }
    }
}
