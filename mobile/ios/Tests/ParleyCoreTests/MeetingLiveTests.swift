import XCTest
@testable import ParleyCore

final class MeetingLiveTests: XCTestCase {
    func testMeetingCaptureMode() {
        XCTAssertEqual(MeetingCaptureMode.select(agentIncluded: false, voiceProcessingAvailable: false), .raw)
        XCTAssertEqual(MeetingCaptureMode.select(agentIncluded: false, voiceProcessingAvailable: true), .raw)
        XCTAssertEqual(MeetingCaptureMode.select(agentIncluded: true, voiceProcessingAvailable: false), .raw)
        XCTAssertEqual(MeetingCaptureMode.select(agentIncluded: true, voiceProcessingAvailable: true), .voiceProcessed)
    }

    func testCaptureOffsetsKeepWallClockGaps() {
        let start = Date(timeIntervalSince1970: 1_800_000_000.125)
        XCTAssertEqual(MeetingClock.milliseconds(since: start, at: start.addingTimeInterval(-1)), 0)
        XCTAssertEqual(MeetingClock.milliseconds(since: start, at: start.addingTimeInterval(65.25)), 65_250)
    }

    func testFullBacklogRetainsOriginalTimesAndRetriesHead() {
        var frames = MeetingFrames(limit: 5)
        frames.append(Data([1, 2, 3]), milliseconds: 100)
        frames.append(Data([4, 5]), milliseconds: 1100)
        frames.append(Data([6]), milliseconds: 2100)
        for status in [0, 404, 429, 503] {
            XCTAssertFalse(frames.complete(status: status))
            XCTAssertEqual(frames.bytes, 5)
            XCTAssertEqual(frames.first?.milliseconds, 100)
        }
        XCTAssertTrue(frames.complete(status: 201))
        XCTAssertEqual(frames.first?.jpeg, Data([4, 5]))
        XCTAssertEqual(frames.first?.milliseconds, 1100)
        XCTAssertTrue(frames.complete(status: 200))
        XCTAssertNil(frames.first)
        XCTAssertEqual(frames.bytes, 0)
    }

    func testBadFramesDoNotBlockTheQueue() {
        var frames = MeetingFrames(limit: 1)
        frames.append(Data([1, 2]), milliseconds: 0)
        XCTAssertNil(frames.first)
        for status in [400, 409, 413, 415] {
            frames.append(Data([1]), milliseconds: 10)
            XCTAssertTrue(frames.complete(status: status))
            XCTAssertEqual(frames.bytes, 0)
        }
    }

    @MainActor
    func testMeetingDocumentTracksCorrectionsByCaptureAcrossReplay() throws {
        let store = DocShelfStore(device: "test")
        let api = ParleyAPI(base: try XCTUnwrap(URL(string: "https://example.invalid")))
        func push(_ time: Int, _ text: String, _ title: String = "Notes (live)") throws {
            let json = #"{"type":"doc_show","source":"capture","capture_id":"cap_1","path":"/notes.md","format":"markdown","title":"\#(title)","content":"\#(text)","displayed_at":\#(time),"_replay":true}"#
            let envelope = try JSONDecoder().decode(Envelope.self, from: Data(json.utf8))
            store.receive(.envelope(envelope), api: api)
        }
        try push(1, "")
        XCTAssertEqual(store.transcript("cap_1")?.content, "")
        try push(2, "hello")
        try push(3, "Speaker 1 — hello")
        try push(2, "old")
        XCTAssertEqual(store.transcript("cap_1")?.content, "Speaker 1 — hello")
        try push(4, "Final", "Notes")
        XCTAssertEqual(store.transcript("cap_1")?.title, "Notes")
        XCTAssertNil(store.transcript("cap_2"))
        XCTAssertNil(store.fresh)
        store.discardMeeting("cap_1")
        XCTAssertNil(store.transcript("cap_1"))
    }
}
