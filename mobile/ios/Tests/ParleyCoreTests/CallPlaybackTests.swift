import XCTest
@testable import ParleyCore

/// The Realtime call's playback reports. The first block ports test/realtime-playback.test.ts (the web reporter)
/// case for case; the phone has no media element, so "heard" is the marker's sent audio less the jitter delay plus
/// the time since the marker. The web case "a muted speaker sends nothing" has no counterpart: the phone plays the
/// WebRTC track natively and has no speaker mute.
final class CallPlaybackTests: XCTestCase {
    typealias Report = CallPlaybackReports.Report

    // ── ported from test/realtime-playback.test.ts ────────────────────

    func testNothingIsReportedBeforeAnyAudioHasBeenHeard() {
        var reports = CallPlaybackReports()
        // Web: the first marker (sent 20 ms, 20 ms jitter) reports nothing.
        XCTAssertNil(reports.playout(reply: "r", sentMs: 20, atSample: 24_000, delayMs: 20, now: 10).report)
    }

    func testAMarkerReportsTheHeardPartOnTheMicClockWithWhatIsStillQueued() {
        var reports = CallPlaybackReports()
        _ = reports.playout(reply: "r", sentMs: 20, atSample: 24_000, delayMs: 20, now: 10)
        // Web: { reply_id: 'r', played_ms: 80, queued_ms: 40, at_sample: 24000 } from its element clock.
        XCTAssertEqual(reports.playout(reply: "r", sentMs: 120, atSample: 26_400, delayMs: 20, now: 10.1).report,
                       Report(reply: "r", played: 100, sample: 26_400, queued: 20))
    }

    func testAnInterruptionBeforeAnyMarkerOfTheReplySaysNothing() {
        var reports = CallPlaybackReports()
        // Web: interrupted before the reply's mic clock is known → no report.
        XCTAssertNil(reports.stop(interrupted: true, now: 10))
    }

    func testAnInterruptedNewReplyFlushesItsOwnIdOnItsMicClockWithNothingQueued() {
        var reports = CallPlaybackReports()
        _ = reports.playout(reply: "r", sentMs: 320, atSample: 24_000, delayMs: 20, now: 10)
        _ = reports.stop(interrupted: true, now: 10)
        _ = reports.playout(reply: "next", sentMs: 20, atSample: 480, delayMs: 0, now: 11)
        let flush = reports.stop(interrupted: true, now: 11.01)
        XCTAssertEqual(flush?.reply, "next")
        XCTAssertEqual(flush?.queued, 0)
        XCTAssertTrue((480..<24_000).contains(flush?.sample ?? -1))
    }

    // ── review findings ───────────────────────────────────────────────

    /// H6: the interrupted report is the heard part at that moment, on the same instant as its at_sample.
    func testAnInterruptionReportsWhatWasHeardAtThatMoment() {
        var reports = CallPlaybackReports()
        let first = reports.playout(reply: "r1", sentMs: 220, atSample: 48_000, delayMs: 120, now: 10).report
        XCTAssertEqual(first, Report(reply: "r1", played: 100, sample: 48_000, queued: 120))
        // 110 ms later 210 ms has reached the speaker; the mic clock moved on 2 640 samples.
        XCTAssertEqual(reports.stop(interrupted: true, now: 10.11), Report(reply: "r1", played: 210, sample: 50_640, queued: 0))
        // Never more than was sent, however late.
        _ = reports.playout(reply: "r2", sentMs: 400, atSample: 0, delayMs: 100, now: 20)
        XCTAssertEqual(reports.stop(interrupted: true, now: 21)?.played, 400)
    }

    /// H7: with a short jitter delay the follow-up still waits past the next marker, so a streaming reply never
    /// reads as drained between markers.
    func testNoDrainedReportBetweenTheMarkersOfAStreamingReply() {
        var reports = CallPlaybackReports()
        let (_, retry) = reports.playout(reply: "r", sentMs: 20, atSample: 0, delayMs: 60, now: 0)
        XCTAssertGreaterThan(retry ?? 0, CallPlaybackReports.markerIntervalMs)
        // The next marker arrives first (CallSession cancels the follow-up); a stale follow-up does nothing.
        let next = reports.playout(reply: "r", sentMs: 220, atSample: 4_800, delayMs: 60, now: 0.2)
        XCTAssertEqual(next.report, Report(reply: "r", played: 160, sample: 4_800, queued: 60))
        XCTAssertNil(reports.drained(reply: "r", sentMs: 20, now: 0.22))
        // The last marker, then silence past the interval: the whole reply was heard.
        XCTAssertEqual(reports.drained(reply: "r", sentMs: 220, now: 0.42), Report(reply: "r", played: 220, sample: 10_080, queued: 0))
    }

    /// H8: a reply that already played out is not reported again when a later interruption arrives.
    func testAnInterruptionAfterTheReplyDrainedReportsNothing() {
        var reports = CallPlaybackReports()
        _ = reports.playout(reply: "item_1", sentMs: 200, atSample: 48_000, delayMs: 0, now: 10)
        _ = reports.drained(reply: "item_1", sentMs: 200, now: 10.22)
        XCTAssertNil(reports.stop(interrupted: true, now: 25))
    }

    func testAReconnectForgetsTheReply() {
        var reports = CallPlaybackReports()
        _ = reports.playout(reply: "r", sentMs: 200, atSample: 0, delayMs: 50, now: 2)
        XCTAssertNil(reports.stop(interrupted: false, now: 2.1))
        XCTAssertNil(reports.drained(reply: "r", sentMs: 200, now: 2.3))
        XCTAssertNil(reports.stop(interrupted: true, now: 2.4))
    }

    /// M7: malformed markers change nothing; a non-finite jitter delay cannot trap.
    func testMalformedMarkersAndStatsAreHarmless() {
        var reports = CallPlaybackReports()
        for (id, sent, sample) in [("", 20, 0), ("r", -20, 0), ("r", 20, -100)] {
            let (report, retry) = reports.playout(reply: id, sentMs: sent, atSample: sample, delayMs: 0, now: 1)
            XCTAssertNil(report)
            XCTAssertNil(retry)
        }
        XCTAssertNil(reports.stop(interrupted: true, now: 1.1))
        for delay in [Double.infinity, -.infinity, .nan, -50] {
            var fresh = CallPlaybackReports()
            let report = fresh.playout(reply: "r", sentMs: 200, atSample: 0, delayMs: delay, now: 1).report
            XCTAssertEqual(report?.played, 200)
        }
    }

    func testTheDataChannelReportCarriesTheBridgesStringReplyID() throws {
        let data = try VoiceProtocol.playback(reply: "item_1", played: 140, sample: 48_000, queued: 60).encode(transport: .dc)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(object["type"] as? String, "live-playback")
        XCTAssertEqual(object["reply_id"] as? String, "item_1")
        XCTAssertEqual(object["played_ms"] as? Int, 140)
        XCTAssertEqual(object["at_sample"] as? Int, 48_000)
        XCTAssertEqual(object["queued_ms"] as? Int, 60)
        XCTAssertThrowsError(try VoiceProtocol.playback(reply: "item_1", played: 1, sample: 0, queued: 0).encode(transport: .socket))
    }
}
