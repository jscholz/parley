import XCTest
@testable import ParleyCore

/// The audio session as the recorder met it, on a clock the test owns.
private struct FakeSession {
    /// Before this, activating is refused ('!int').
    var refusedUntil: TimeInterval = 0
    /// Before this, the session activates but there is no input.
    var micFreeAt: TimeInterval = 0
    /// A session that came back without an input keeps none until it is deactivated and built again.
    var needsRebuild = false

    enum Result: Equatable { case recording, refused, noInput }

    mutating func start(at now: TimeInterval, rebuild: Bool) -> Result {
        if now < refusedUntil { return .refused }
        if rebuild { needsRebuild = false }
        if now < micFreeAt || needsRebuild { return .noInput }
        return .recording
    }
}

/// Drives `MicReacquire` the way `NativeRecorder` does: one timer for the next attempt, signals as they arrive.
private struct Replay {
    var mic: MicReacquire
    var session: FakeSession
    var inFront = true
    var journal: [String] = []
    var attemptTimes: [TimeInterval] = []
    var rebuilds = 0
    var resumedAt: TimeInterval?
    var lostMs: Int64?

    init(policy: MicReacquire.Policy, session: FakeSession) {
        mic = MicReacquire(policy: policy)
        self.session = session
    }

    mutating func lose(at now: TimeInterval) { mic.lost(at: now) }

    /// Runs until recording resumes or `until` (the user's stop). Fails if the microphone is lost with no
    /// attempt scheduled.
    mutating func run(signals: [(at: TimeInterval, signal: MicReacquire.Signal)] = [], until: TimeInterval,
                      file: StaticString = #filePath, line: UInt = #line) {
        var pending = signals.sorted { $0.at < $1.at }
        while resumedAt == nil {
            guard let due = mic.nextAttemptAt else {
                XCTFail("the microphone is lost and no attempt is scheduled", file: file, line: line)
                return
            }
            if let next = pending.first, next.at <= due {
                if next.at > until { return }
                pending.removeFirst()
                _ = mic.signal(next.signal, at: next.at)
                continue
            }
            if due > until { return }
            attempt(at: due)
        }
    }

    mutating func attempt(at now: TimeInterval, forced: String? = nil) {
        guard let attempt = mic.begin(at: now, inFront: inFront, forced: forced) else { return }
        attemptTimes.append(now)
        if attempt.resetSession { rebuilds += 1 }
        switch session.start(at: now, rebuild: attempt.resetSession) {
        case .recording:
            let lost = mic.end(at: now)
            journal.append(MicReacquire.resumedLine(attempt, lostMs: lost))
            resumedAt = now
            lostMs = lost
        case .refused:
            journal.append(MicReacquire.failedLine(attempt, "Session activation failed [NSOSStatusErrorDomain 560557684 '!int']"))
            mic.failed(noInput: false, at: now)
        case .noInput:
            journal.append(MicReacquire.failedLine(attempt, "no audio input available [ParleyNative.NativeRecorder.RecorderError 2]"))
            mic.failed(noInput: true, at: now)
        }
    }
}

final class MicReacquireTests: XCTestCase {
    /// The recorder as it was on 2026-12-31: one try after 1 s, then every 3 s; only "interruption ended" and the
    /// app coming to the front pulled an attempt in; the session was never rebuilt.
    private static let before = MicReacquire.Policy(delays: [1, 3], signals: [.interruptionEnded, .appActive, .appForeground],
                                                    spacing: 0, resetAfter: 0)

    // cap_1798751360830_361281, seconds into the recording, from its journal:
    //   +330964ms INTERRUPTED: iOS audio interruption reason=0 | … in=none out=Speaker app=active
    //   +331980ms re-acquire failed (retry, attempt 1): Session activation failed [… 560557684 '!int']
    //   +334988ms re-acquire failed (retry, attempt 2): no audio input available                (… 42 more, app=active)
    //   +464836ms RESUMED after 133872 ms (retry, attempt 45) | … in=MicrophoneBuiltIn
    //   +468439ms stopped sealed=68 interruptions=1 lost_ms=133872
    // No "interruption ended", no app state change and no journaled route change in between. The microphone
    // came back between attempt 44 (+460.98 s) and attempt 45 (+463.98 s).
    private static let lostAt = 330.964
    private static let stoppedAt = 468.439
    private static func incident(micFreeAt: TimeInterval) -> FakeSession {
        FakeSession(refusedUntil: 333.0, micFreeAt: micFreeAt)
    }

    private func replayIncident(_ policy: MicReacquire.Policy, micFreeAt: TimeInterval, routeChange: Bool) -> Replay {
        var replay = Replay(policy: policy, session: Self.incident(micFreeAt: micFreeAt))
        replay.lose(at: Self.lostAt)
        replay.run(signals: routeChange ? [(micFreeAt, .routeChange)] : [], until: Self.stoppedAt)
        return replay
    }

    func testIncident1231ResumesTheMomentTheMicrophoneIsFree() {
        let free = 461.5
        let replay = replayIncident(.standard, micFreeAt: free, routeChange: true)
        guard let resumed = replay.resumedAt, let lost = replay.lostMs else { return XCTFail("never resumed") }
        XCTAssertEqual(resumed, free, accuracy: 0.001, "the route change that brings the microphone back is an attempt")
        XCTAssertLessThanOrEqual(lost, Int64((free - Self.lostAt) * 1000) + 500, "lost no more than the time iOS withheld the microphone")
        XCTAssertEqual(replay.journal.last, "RESUMED after \(lost) ms (route change, attempt \(replay.attemptTimes.count))")
    }

    func testIncident1231WithNoSignalAtAllIsBoundedByTheTimer() {
        for free in stride(from: 455.0, through: 466.0, by: 0.37) {
            let replay = replayIncident(.standard, micFreeAt: free, routeChange: false)
            guard let resumed = replay.resumedAt else { XCTFail("never resumed (free at \(free))"); continue }
            XCTAssertLessThanOrEqual(resumed - free, 3.0, "free at \(free)")
        }
    }

    func testIncident1231EveryAttemptIsJournaledAndNoneIsLate() {
        let replay = replayIncident(.standard, micFreeAt: 461.5, routeChange: true)
        XCTAssertEqual(replay.journal.count, replay.attemptTimes.count)
        for (index, line) in replay.journal.enumerated() {
            XCTAssertTrue(line.contains("attempt \(index + 1))") || line.contains("attempt \(index + 1),"), line)
        }
        XCTAssertEqual(replay.attemptTimes.first ?? 0, Self.lostAt + 0.5, accuracy: 0.001, "the first try does not wait a second")
        XCTAssertTrue(replay.journal[0].contains("'!int'"))
        XCTAssertTrue(replay.journal[2].contains("no audio input available"))
        for (a, b) in zip(replay.attemptTimes, replay.attemptTimes.dropFirst()) {
            XCTAssertLessThanOrEqual(b - a, 3.0 + 0.001)
            XCTAssertGreaterThanOrEqual(b - a, 0.5 - 0.001)
        }
    }

    /// A session that activates with no input and stays that way until it is deactivated (one reading of the
    /// 43 identical "no audio input available" results with the app in front) is rebuilt, in front only.
    func testASessionLeftWithoutAnInputIsRebuilt() {
        var session = Self.incident(micFreeAt: 340)
        session.needsRebuild = true
        var replay = Replay(policy: .standard, session: session)
        replay.lose(at: Self.lostAt)
        replay.run(until: Self.stoppedAt)
        guard let resumed = replay.resumedAt else { return XCTFail("never resumed") }
        XCTAssertLessThanOrEqual(resumed - 340, 15.0)
        XCTAssertTrue(replay.journal.last?.contains("session rebuilt") == true, replay.journal.last ?? "")

        var background = Replay(policy: .standard, session: session)
        background.inFront = false
        background.lose(at: Self.lostAt)
        background.run(until: Self.stoppedAt)
        XCTAssertEqual(background.rebuilds, 0, "a session deactivated in the background may not be allowed back")
        XCTAssertNotNil(background.mic.nextAttemptAt, "still trying")
    }

    /// The same replays against the schedule the recorder had that day: these are the bounds it missed.
    func testTheScheduleOf1231MissedTheseBounds() {
        let free = 461.5
        let replay = replayIncident(Self.before, micFreeAt: free, routeChange: true)
        XCTAssertEqual(replay.attemptTimes.first ?? 0, Self.lostAt + 1, accuracy: 0.001)
        XCTAssertEqual(replay.attemptTimes.count, 45, "as journaled: resumed on attempt 45")
        XCTAssertGreaterThan((replay.resumedAt ?? .infinity) - free, 2.0, "it ignored the route change and waited for its timer")

        var session = Self.incident(micFreeAt: 340)
        session.needsRebuild = true
        var stuck = Replay(policy: Self.before, session: session)
        stuck.lose(at: Self.lostAt)
        stuck.run(until: Self.stoppedAt)
        XCTAssertNil(stuck.resumedAt, "it never rebuilt the session")
    }

    func testSignalsPullTheNextAttemptIn() {
        for signal in MicReacquire.Signal.allCases {
            var mic = MicReacquire()
            mic.lost(at: 100)
            XCTAssertNotNil(mic.begin(at: 100.5, inFront: true))
            mic.failed(noInput: false, at: 100.5)
            XCTAssertNotNil(mic.begin(at: 101.5, inFront: true))
            mic.failed(noInput: false, at: 101.5)
            XCTAssertEqual(mic.nextAttemptAt ?? 0, 103.5, accuracy: 0.001)
            XCTAssertTrue(mic.signal(signal, at: 102.25), signal.rawValue)
            XCTAssertEqual(mic.nextAttemptAt ?? 0, 102.25, accuracy: 0.001)
            XCTAssertEqual(mic.begin(at: 102.25, inFront: true)?.why, signal.rawValue)
        }
    }

    func testAStormOfRouteChangesIsOneAttemptPerTimerAttempt() {
        var replay = Replay(policy: .standard, session: FakeSession(micFreeAt: .infinity))
        replay.lose(at: 0)
        let storm = stride(from: 10.0, to: 40.0, by: 0.05).map { (at: $0, signal: MicReacquire.Signal.routeChange) }
        replay.run(signals: storm, until: 40)
        let during = replay.attemptTimes.filter { $0 >= 10 && $0 < 40 }
        XCTAssertLessThanOrEqual(during.count, 21, "ten timer attempts in 30 s, and at most one more for each")
        for (a, b) in zip(replay.attemptTimes, replay.attemptTimes.dropFirst()) { XCTAssertGreaterThanOrEqual(b - a, 0.5 - 0.001) }
    }

    func testASignalRightAfterAnAttemptWaitsForTheSpacing() {
        var mic = MicReacquire()
        mic.lost(at: 0)
        _ = mic.begin(at: 0.5, inFront: true)
        mic.failed(noInput: true, at: 0.5)
        XCTAssertTrue(mic.signal(.interruptionEnded, at: 0.6))
        XCTAssertEqual(mic.nextAttemptAt ?? 0, 1.0, accuracy: 0.001)
        XCTAssertNil(mic.begin(at: 0.6, inFront: true), "not due yet")
        XCTAssertEqual(mic.begin(at: 1.0, inFront: true)?.why, "interruption ended")
    }

    func testTheOwnerCanForceAnAttemptAndStoppingEndsTheSchedule() {
        var mic = MicReacquire()
        XCTAssertNil(mic.begin(at: 0, inFront: true, forced: "route change"), "nothing is lost")
        XCTAssertFalse(mic.signal(.appActive, at: 0))
        mic.lost(at: 10)
        XCTAssertEqual(mic.begin(at: 10, inFront: true, forced: "route change"), MicReacquire.Attempt(number: 1, why: "route change", resetSession: false))
        mic.failed(noInput: false, at: 10)
        XCTAssertEqual(mic.nextAttemptAt ?? 0, 11, accuracy: 0.001)
        XCTAssertEqual(mic.lostMs(at: 12.5), 2500)
        XCTAssertEqual(mic.end(at: 14), 4000, "the user stopped")
        XCTAssertFalse(mic.isLost)
        XCTAssertNil(mic.nextAttemptAt)
        XCTAssertNil(mic.begin(at: 20, inFront: true))
    }

    func testTheNoticeSaysWhatIsTrueForWhereTheAppIs() {
        let front = MicReacquire.notice(reason: "iOS audio interruption reason=0", background: false)
        XCTAssertTrue(front.body.contains("Nothing is being recorded"))
        XCTAssertTrue(front.body.contains("resumes by itself"))
        XCTAssertFalse(front.title.contains("open Parley") || front.body.contains("Open Parley"), "the app is open")
        let back = MicReacquire.notice(reason: nil, background: true)
        XCTAssertTrue(back.body.contains("Nothing is being recorded"))
        XCTAssertTrue(back.body.contains("Open Parley to resume"))
        XCTAssertFalse(back.body.contains("resumes by itself"), "in the background it may not")
        XCTAssertTrue(MicReacquire.reminder.body.contains("Open Parley"))
    }
}
