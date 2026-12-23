import XCTest
@testable import ParleyCore

final class AgentPresenceTests: XCTestCase {
    func testSignalPriority() {
        func state(_ connected: Bool = true, retry: Bool = false, failed: Bool = false,
                   speaking: Bool = false, working: Bool = false, muted: Bool = false) -> AgentPresenceState {
            AgentPresenceState.resolve(.call, connected: connected, reconnecting: retry, failed: failed,
                                       speaking: speaking, working: working, muted: muted)
        }
        XCTAssertEqual(state(false), .connecting)
        XCTAssertEqual(state(), .listening)
        XCTAssertEqual(state(muted: true), .muted)
        XCTAssertEqual(state(working: true, muted: true), .working)
        XCTAssertEqual(state(speaking: true, working: true), .working)
        XCTAssertEqual(state(false, retry: true, speaking: true), .reconnecting)
        XCTAssertEqual(state(retry: true, failed: true), .failed)
    }

    func testMeetingMuteOverridesDelegation() {
        XCTAssertEqual(AgentPresenceState.resolve(.meeting, connected: true, reconnecting: false, failed: false,
                                                  speaking: true, working: true, muted: true), .muted)
    }

    func testBridgeEventsAndRecordingIndicator() {
        var live = LiveCallState()
        func receive(_ json: String) { _ = live.receive(Data(json.utf8)) }
        func state() -> AgentPresenceState { live.presence(muted: false, recovering: false) }
        XCTAssertEqual(state(), .connecting)
        receive(#"{"type":"live-state","state":"ready"}"#)
        XCTAssertEqual(state(), .listening)
        live.audible = true
        XCTAssertEqual(state(), .speaking)
        receive(#"{"type":"live-delegation","state":"started"}"#)
        XCTAssertEqual(state(), .working)
        receive(#"{"type":"live-delegation","state":"finished"}"#)
        XCTAssertEqual(state(), .speaking)
        receive(#"{"type":"live-state","state":"reconnecting"}"#)
        XCTAssertEqual(state(), .reconnecting)
        receive(#"{"type":"live-state","state":"failed"}"#)
        XCTAssertEqual(state(), .failed)

        for save in LiveCallSave.allCases {
            live = LiveCallState(save: save)
            XCTAssertFalse(live.recordingAudio)
            receive(#"{"type":"live-recording","state":"on"}"#)
            XCTAssertEqual(live.recordingAudio, save == .full)
            receive(#"{"type":"live-recording","state":"off"}"#)
            XCTAssertFalse(live.recordingAudio)
        }
    }

    func testCardSnapsAndFitsAboveKeyboard() {
        let card = CGSize(width: 180, height: 140)
        let area = SelfViewArea(viewport: CGSize(width: 390, height: 500), minimized: false, card: card)
        XCTAssertEqual(area.position(.topRight), CGPoint(x: 198, y: 12))
        for corner in SelfViewArea.Corner.allCases {
            XCTAssertEqual(area.nearest(area.position(corner)), corner)
        }
        let small = SelfViewArea(viewport: CGSize(width: 390, height: 60), minimized: false, card: card)
        XCTAssertEqual(small.size, CGSize(width: 36, height: 36))
        XCTAssertEqual(small.position(.bottomRight).y, 12)
    }
}
