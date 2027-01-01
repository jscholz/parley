import CoreGraphics
import XCTest
@testable import ParleyCore

/// The transcript list's scroll arithmetic (TranscriptList.swift).
final class TranscriptScrollTests: XCTestCase {
    // A 2000 pt chat in an 800 pt list, the composer 80 pt over its bottom.
    private let content: CGFloat = 2000, viewport: CGFloat = 800, composer: CGFloat = 80

    func testBottomShowsTheEndAboveTheComposer() {
        XCTAssertEqual(TranscriptScroll.bottomOffset(contentHeight: content, viewport: viewport, insetTop: 0, insetBottom: composer), 1280)
        // Shorter than the list: the top.
        XCTAssertEqual(TranscriptScroll.bottomOffset(contentHeight: 300, viewport: viewport, insetTop: 10, insetBottom: composer), -10)
    }

    /// Long-press with the keyboard up: the keyboard (300 pt) goes, the list grows to 1100 pt and is held still at
    /// 1280 + 300 = 1580 past its new bottom. Once the finger lifts it settles to the bottom...
    func testSettleGoesToTheBottomWhenTheSelectionStaysInSight() {
        let bottom = TranscriptScroll.bottomOffset(contentHeight: content, viewport: 1100, insetTop: 0, insetBottom: composer)
        XCTAssertEqual(bottom, 980)
        // Selected text at 1300…1320 in content: on screen at 1300-980 = 320 pt after settling, well clear.
        XCTAssertEqual(TranscriptScroll.settleOffset(offset: 1280, bottom: bottom, viewport: 1100, insetTop: 0, insetBottom: composer,
                                                     keep: 1300...1320), bottom)
    }

    /// Settling down to the bottom can never push text under the composer: the content's end lands on its top edge.
    func testSettlingDownKeepsEvenTheLastLineInSight() {
        // Text pressed just above where the keyboard was: the last line, 1980…2000 in content.
        let offset = TranscriptScroll.settleOffset(offset: 1280, bottom: 980, viewport: 1100, insetTop: 0, insetBottom: composer, keep: 1980...2000)
        XCTAssertEqual(offset, 980)
        XCTAssertLessThanOrEqual(2000 - offset, 1100 - composer)
    }

    func testSettleNeverOvershootsWhereTheListIs() {
        // The selection near the top would allow more, but the settle never goes past the bottom or the start.
        XCTAssertEqual(TranscriptScroll.settleOffset(offset: 1280, bottom: 980, viewport: 1100, insetTop: 0, insetBottom: composer, keep: 1290...1300), 980)
        // Already at the bottom: nothing to do.
        XCTAssertEqual(TranscriptScroll.settleOffset(offset: 980, bottom: 980, viewport: 1100, insetTop: 0, insetBottom: composer, keep: 1500...1520), 980)
    }

    func testSettleTowardABottomBelowKeepsTheSelectionStart() {
        // The reply grew under a held selection: the bottom is now below. Follow it only while the selection's top
        // stays below the top inset.
        let offset = TranscriptScroll.settleOffset(offset: 1000, bottom: 1600, viewport: 800, insetTop: 50, insetBottom: composer, keep: 1200...1220)
        XCTAssertEqual(offset, 1150)
    }

    func testSettleWithoutASelectionIsTheBottom() {
        XCTAssertEqual(TranscriptScroll.settleOffset(offset: 1280, bottom: 980, viewport: 1100, insetTop: 0, insetBottom: composer, keep: nil), 980)
    }

    // MARK: Jump to latest

    func testJumpShowsPastTheWebThreshold() {
        XCTAssertEqual(TranscriptScroll.jumpThreshold, 300)
        XCTAssertFalse(TranscriptScroll.showsJump(offset: 1280, bottom: 1280, hasNewer: false))
        XCTAssertFalse(TranscriptScroll.showsJump(offset: 980, bottom: 1280, hasNewer: false), "exactly 300 up: still near the bottom")
        XCTAssertTrue(TranscriptScroll.showsJump(offset: 979, bottom: 1280, hasNewer: false))
        // A window with newer rows not loaded has its own Latest button.
        XCTAssertFalse(TranscriptScroll.showsJump(offset: 0, bottom: 1280, hasNewer: true))
    }

    func testJumpAnimatesOnlyTheLastScreenful() {
        // Far up: start one screen above the bottom.
        XCTAssertEqual(TranscriptScroll.jumpStart(offset: 0, bottom: 20_000, viewport: 800), 19_200)
        // Within a screen: animate from where the reader is.
        XCTAssertEqual(TranscriptScroll.jumpStart(offset: 19_500, bottom: 20_000, viewport: 800), 19_500)
        // Past the bottom (held still during a selection): never start below it.
        XCTAssertEqual(TranscriptScroll.jumpStart(offset: 20_300, bottom: 20_000, viewport: 800), 20_000)
    }

    private func reply(_ id: Int) -> TranscriptItem { .assistant(Message(id: id, key: nil, text: "r\(id)", date: nil)) }
    private func mine(_ id: Int) -> TranscriptItem { .user(Message(id: id, key: nil, text: "u\(id)", date: nil)) }

    func testArrivalsCountRepliesAddedAtTheEnd() {
        let old = [mine(1), reply(2)]
        XCTAssertEqual(TranscriptScroll.arrivals(from: old, to: old + [mine(3), reply(4), .working(id: 5)]), [4])
        XCTAssertEqual(TranscriptScroll.arrivals(from: old, to: old + [.spoken(Message(id: 6, key: nil, text: "s", date: nil), role: "assistant"),
                                                                       .spoken(Message(id: 7, key: nil, text: "s", date: nil), role: "user"),
                                                                       .approval(id: 8, key: nil, text: "run", date: nil)]), [6, 8])
    }

    func testArrivalsIgnoreAnOlderPageAndEditsAndAFirstLoad() {
        let old = [mine(10), reply(11)]
        // An older page loaded above.
        XCTAssertEqual(TranscriptScroll.arrivals(from: old, to: [reply(1), reply(2)] + old), [])
        // A streaming reply growing in place.
        XCTAssertEqual(TranscriptScroll.arrivals(from: old, to: [mine(10), .assistant(Message(id: 11, key: nil, text: "more", date: nil))]), [])
        // The chat's first load is not "new while scrolled up".
        XCTAssertEqual(TranscriptScroll.arrivals(from: [], to: old), [])
    }
}
