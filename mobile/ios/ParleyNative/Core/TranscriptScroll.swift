import CoreGraphics
import Foundation

/// The transcript list's scroll arithmetic, kept free of UIKit so it can be tested. Offsets are a scroll view's
/// vertical content offsets; `viewport` is the list's height; insets are its adjusted content insets.
enum TranscriptScroll {
    /// The offset that shows the end of the content just above the bottom inset (the composer).
    static func bottomOffset(contentHeight: CGFloat, viewport: CGFloat, insetTop: CGFloat, insetBottom: CGFloat) -> CGFloat {
        max(-insetTop, contentHeight - viewport + insetBottom)
    }

    /// Where to settle a list that follows the bottom once a held touch (a text selection) ends: toward the bottom,
    /// but never so far that the selected text (`keep`, in content coordinates) leaves the visible area, and never
    /// past where the list already is. Without a selection, the bottom.
    static func settleOffset(offset: CGFloat, bottom: CGFloat, viewport: CGFloat, insetTop: CGFloat, insetBottom: CGFloat,
                             keep: ClosedRange<CGFloat>?) -> CGFloat {
        guard let keep else { return bottom }
        // Offsets that keep the selection on screen: its bottom above the composer, its top below the top inset.
        // A selection taller than the screen keeps its start.
        let low = keep.upperBound - (viewport - insetBottom), high = keep.lowerBound - insetTop
        let wanted = min(max(bottom, low), high)
        return min(max(wanted, min(offset, bottom)), max(offset, bottom))
    }

    // MARK: Jump to latest

    /// Scrolled up further than this from the bottom: the jump-to-latest button shows (the web app's
    /// PINNED_THRESHOLD_PX, src/chat.ts).
    static let jumpThreshold: CGFloat = 300

    /// The jump-to-latest button: whether it shows, and how many replies came in while the reader was scrolled up.
    struct Jump: Equatable {
        var shown = false
        var unseen = 0
    }

    static func showsJump(offset: CGFloat, bottom: CGFloat, hasNewer: Bool) -> Bool {
        !hasNewer && bottom - offset > jumpThreshold
    }

    /// Where an animated return to the bottom starts: at most one screen above it, so a long way back is skipped
    /// and only the last screenful scrolls.
    static func jumpStart(offset: CGFloat, bottom: CGFloat, viewport: CGFloat) -> CGFloat {
        min(bottom, max(offset, bottom - viewport))
    }

    /// The replies (and requests from the agent) that arrived at the end of the chat between two versions of its
    /// items: rows not there before, after the last row that was. An older page loaded above counts nothing; the
    /// user's own messages count nothing.
    static func arrivals(from old: [TranscriptItem], to new: [TranscriptItem]) -> [Int] {
        guard !old.isEmpty else { return [] }
        let before = Set(old.map(\.id))
        guard let lastKnown = new.lastIndex(where: { before.contains($0.id) }) else { return [] }
        return new[(lastKnown + 1)...].filter { item in
            switch item {
            case .assistant, .approval: return true
            case .spoken(_, let role): return role != "user"
            default: return false
            }
        }.map(\.id)
    }
}
