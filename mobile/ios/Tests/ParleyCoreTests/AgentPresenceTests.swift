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

final class PresenceWaveformTests: XCTestCase {
    private func bars(_ state: AgentPresenceState, mic: Double = 0, agent: Double = 0,
                      reduced: Bool = false, count: Int = 5, time: Double = 0) -> [Double] {
        PresenceWaveform.heights(state: state, micLevel: mic, agentLevel: agent,
                                 reducedMotion: reduced, count: count, time: time)
    }

    func testListeningBaselineAndSpeech() {
        for count in [5, 11] {
            let quiet = bars(.listening, count: count)
            XCTAssertEqual(quiet.count, count)
            XCTAssertTrue(quiet.allSatisfy { (7...10).contains($0) })
            XCTAssertNotEqual(quiet, bars(.listening, count: count, time: 1))
            XCTAssertEqual(quiet, bars(.listening, agent: 1, count: count))
            let medium = bars(.listening, mic: 0.4, count: count)
            let loud = bars(.listening, mic: 1, count: count)
            for index in quiet.indices {
                XCTAssertLessThan(quiet[index], medium[index])
                XCTAssertLessThan(medium[index], loud[index])
            }
        }
    }

    func testAgentAndMutedSources() {
        let speaking = bars(.speaking, agent: 0.8)
        XCTAssertEqual(speaking, bars(.speaking, mic: 1, agent: 0.8))
        XCTAssertNotEqual(speaking, bars(.speaking))
        XCTAssertEqual(bars(.muted), bars(.muted, mic: 1, agent: 1, time: 1))
    }

    func testReducedMotionHasNoTimeDependence() {
        let speech = bars(.listening, mic: 0.8, reduced: true)
        XCTAssertEqual(speech, bars(.listening, mic: 0.8, reduced: true, time: 2))
        XCTAssertNotEqual(speech, bars(.listening, reduced: true))
    }

    func testAttackReleaseAndNoiseFloor() {
        XCTAssertEqual(PresenceWaveform.smooth(0, sample: 0.005, elapsed: 1), 0)
        XCTAssertEqual(PresenceWaveform.smooth(0, sample: 1, elapsed: 0.06), 0.632, accuracy: 0.001)
        XCTAssertEqual(PresenceWaveform.smooth(1, sample: 0, elapsed: 0.25), 0.368, accuracy: 0.001)
    }
}
