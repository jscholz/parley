import XCTest
@testable import ParleyCore

final class AudioGuardTests: XCTestCase {
    func testConsentTable() {
        let cases: [([String: Any], LiveCallSave)] = [
            ([:], .text),
            (["liveCallSave": "full"], .full),
            (["liveCallSave": "text"], .text),
            (["liveCallSave": "off"], .off),
            (["liveCallSave": "unknown"], .text),
            (["callOffRecord": false, "liveCallSave": "full"], .text),
            (["callKeepAudio": false, "liveCallSave": "off"], .text),
            (["callKeepAudio": true, "liveCallSave": "off"], .full),
            (["callOffRecord": true, "liveCallSave": "full"], .off),
            (["callOffRecord": false, "callKeepAudio": false], .text),
            (["callOffRecord": false, "callKeepAudio": true], .full),
            (["callOffRecord": true, "callKeepAudio": false], .off),
            (["callOffRecord": true, "callKeepAudio": true], .off)
        ]
        for (prefs, expected) in cases {
            let choice = CallPrivacy(prefs: prefs)
            XCTAssertEqual(choice.save, expected, "\(prefs)")
            let failed = choice.afterLoadFailure()
            XCTAssertFalse(failed.keepAudio)
            XCTAssertEqual(failed.save, expected == .off ? .off : .text)
        }
    }

    func testRelayCallbacksCannotUndoANewerAnnouncement() {
        var order = RelayOrder()
        XCTAssertTrue(order.accept(1))
        XCTAssertTrue(order.accept(3))
        XCTAssertFalse(order.accept(2)) // lost arrived after ready
        XCTAssertFalse(order.accept(3))
        XCTAssertTrue(order.accept(5))
        XCTAssertFalse(order.accept(4)) // ready arrived after lost
        XCTAssertTrue(order.accept(6))
    }

    func testMeetingRetriesAreBounded() {
        var retry = MeetingRetry()
        XCTAssertEqual(retry.delayMilliseconds(for: .socket), 500)
        XCTAssertEqual(retry.delayMilliseconds(for: .timeout), 1000)
        XCTAssertEqual(retry.delayMilliseconds(for: .server), 2000)
        XCTAssertEqual(retry.delayMilliseconds(for: .socket), 4000)
        XCTAssertNil(retry.delayMilliseconds(for: .timeout))
        XCTAssertNil(retry.delayMilliseconds(for: .socket))
        retry = MeetingRetry()
        for failure in [MeetingVoiceFailure.refused, .invalidReply, .speakControl, .relay] {
            XCTAssertNil(retry.delayMilliseconds(for: failure))
        }
        XCTAssertEqual(retry.delayMilliseconds(for: .socket), 500)
    }

    func testAudioOwnership() {
        for current in AudioUse.allCases {
            for request in AudioUse.allCases where request != .none {
                for headphones in [false, true] {
                    let allowed = current == .none || (current == .meeting && request == .readAloud && headphones)
                    XCTAssertEqual(current.refusal(for: request, headphones: headphones) == nil, allowed,
                                   "\(current) → \(request), headphones \(headphones)")
                }
            }
        }
    }
}
