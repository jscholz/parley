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
}
