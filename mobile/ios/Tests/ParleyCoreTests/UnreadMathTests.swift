import XCTest
@testable import ParleyCore

/// The Unread chip, the row badges and the app icon show one number (docs/NOTIFICATIONS.md).
final class UnreadMathTests: XCTestCase {
    private let list = [
        UnreadChat(chatID: "a", unreadCount: 12, markedUnread: false),
        UnreadChat(chatID: "b", unreadCount: 6, markedUnread: false),
        UnreadChat(chatID: "c", unreadCount: 1, markedUnread: true),
        UnreadChat(chatID: "d", unreadCount: 0, markedUnread: false),
    ]
    private let unread: Set<String> = ["a", "b", "c"]
    private let counts = ["a": 12, "b": 6, "c": 0]

    func testChipCountsMessagesNotChats() {
        // Three unread chats holding 19 messages: the chip says 19, not 3.
        XCTAssertEqual(UnreadMath.lensTotal(["a", "b", "c", "d", "e"], unread: unread, counts: counts), 19)
    }

    @MainActor func testChipEqualsIconBadgeAndRowSum() {
        let listed = ["a", "b", "c", "d"]
        let rows = listed.map { UnreadMath.number($0, unread: unread, counts: counts) }
        XCTAssertEqual(rows, [12, 6, 1, 0])
        XCTAssertEqual(UnreadMath.lensTotal(listed, unread: unread, counts: counts), rows.reduce(0, +))
        XCTAssertEqual(UnreadMath.lensTotal(listed, unread: unread, counts: counts), ChatListStore.badgeTotal(list))
    }

    func testMarkedByHandCountsOne() {
        XCTAssertEqual(UnreadMath.number(unreadCount: 0, marked: true), 1)
        XCTAssertEqual(UnreadMath.number(unreadCount: nil, marked: true), 1)
        XCTAssertEqual(UnreadMath.number(unreadCount: 4, marked: true), 4)
        XCTAssertEqual(UnreadMath.number(unreadCount: nil, marked: false), 0)
    }

    func testEmptyAndDuplicates() {
        XCTAssertEqual(UnreadMath.lensTotal([], unread: unread, counts: counts), 0)
        XCTAssertEqual(UnreadMath.lensTotal(["d", "e"], unread: unread, counts: counts), 0)
        XCTAssertEqual(UnreadMath.lensTotal(["a", "a"], unread: unread, counts: counts), 12)
    }
}
