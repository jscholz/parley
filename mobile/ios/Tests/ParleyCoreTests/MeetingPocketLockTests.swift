import XCTest
@testable import ParleyCore

final class MeetingPocketLockTests: XCTestCase {
    func testLockRequiresAnEstablishedMeetingAndAnExplicitRequest() {
        XCTAssertFalse(MeetingPocketLock.isPresented(requested: true, isRecording: false, captureID: nil))
        XCTAssertFalse(MeetingPocketLock.isPresented(requested: true, isRecording: true, captureID: nil))
        XCTAssertFalse(MeetingPocketLock.isPresented(requested: true, isRecording: false, captureID: "ending"))
        XCTAssertTrue(MeetingPocketLock.isPresented(requested: true, isRecording: true, captureID: "live"))
        XCTAssertFalse(MeetingPocketLock.isPresented(requested: false, isRecording: true, captureID: "live"))
    }
}
