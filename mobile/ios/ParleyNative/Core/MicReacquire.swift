import Foundation

/// Getting the microphone back after iOS took it away: WHEN the recorder tries again, what it writes down, and
/// what it tells the user. `NativeRecorder` owns the audio session, the engine and the timer; every decision
/// about a lost microphone is made here, so it can be replayed in a test against a recorded journal.
///
/// Written after the meeting of 2026-12-31 (cap_1798751360830_361281): the microphone went at +5:31 with the app
/// in front, iOS never said the interruption had ended, and the recorder was without it for 2 min 14 s. The old
/// loop (one try after 1 s, then every 3 s) did get it back, but it only looked on its own timer, wrote down 6 of
/// its 45 attempts, never rebuilt a session that came back active with no input, and its notification said
/// "Open Parley to resume" to someone who had Parley open.
///
/// The rules:
///  - While the microphone is lost and the user has not stopped, there is ALWAYS a next attempt scheduled:
///    `delays` after the loss (quick at first, then every 3 s for as long as it takes).
///  - A system signal that can mean "the microphone is free" (interruption ended — with or without shouldResume,
///    the app coming to the front, a route change) pulls the next attempt in to now. Each kind of signal may do
///    that once per timer attempt, so a storm of route changes cannot become a storm of attempts.
///  - A session that activates but has no input `resetAfter` times in a row is deactivated and built again
///    (front only: a deactivated session may not be allowed back from the background).
///  - Every attempt and its outcome is one journal line.
///
/// What no rule here can change: iOS gives the microphone to nobody else during an answered phone or FaceTime
/// call, and it suspends a backgrounded app that is not playing or recording about 30 s after it asked for time —
/// once suspended, nothing runs until the user opens the app. The notice says which of the two it is.
struct MicReacquire {
    enum Signal: String, CaseIterable {
        case interruptionEnded = "interruption ended"
        case appActive = "app active"
        case appForeground = "app foreground"
        case routeChange = "route change"
    }

    struct Policy: Equatable {
        /// Wait before attempt 1, 2, 3…; the last value repeats for as long as the microphone is lost.
        var delays: [TimeInterval]
        /// The signals that pull the next attempt in.
        var signals: Set<Signal>
        /// Two attempts are never closer than this.
        var spacing: TimeInterval
        /// Rebuild the session after this many consecutive "active, but no input" results (0 = never).
        var resetAfter: Int

        static let standard = Policy(delays: [0.5, 1, 2, 3], signals: Set(Signal.allCases), spacing: 0.5, resetAfter: 5)
    }

    struct Attempt: Equatable {
        let number: Int
        /// What caused it: "retry" for the timer, a signal's name, or the recorder's own reason.
        let why: String
        /// Deactivate the session before configuring it again.
        let resetSession: Bool
    }

    static let timer = "retry"

    let policy: Policy
    private(set) var lostAt: TimeInterval?
    private(set) var attempts = 0
    /// When the next attempt is due; never nil while the microphone is lost.
    private(set) var nextAttemptAt: TimeInterval?
    private var lastAttemptAt: TimeInterval?
    private var pendingWhy = MicReacquire.timer
    private var spent = Set<Signal>()
    private var noInputRun = 0

    init(policy: Policy = .standard) { self.policy = policy }

    var isLost: Bool { lostAt != nil }

    func lostMs(at now: TimeInterval) -> Int64 {
        lostAt.map { max(0, Int64(((now - $0) * 1000).rounded())) } ?? 0
    }

    private func delay(after made: Int) -> TimeInterval {
        policy.delays.isEmpty ? 3 : policy.delays[min(made, policy.delays.count - 1)]
    }

    /// The microphone is gone (or, when it already was, gone again for a new reason).
    mutating func lost(at now: TimeInterval) {
        if lostAt == nil {
            lostAt = now
            attempts = 0
            noInputRun = 0
            lastAttemptAt = nil
            pendingWhy = MicReacquire.timer
            spent = []
            nextAttemptAt = now + delay(after: 0)
        } else {
            schedule(now + delay(after: 0), why: MicReacquire.timer)
        }
    }

    private mutating func schedule(_ at: TimeInterval, why: String) {
        if let due = nextAttemptAt, due <= at { return }
        nextAttemptAt = at
        pendingWhy = why
    }

    /// A system signal arrived. True when the next attempt moved (the owner re-arms its timer).
    mutating func signal(_ signal: Signal, at now: TimeInterval) -> Bool {
        guard isLost, policy.signals.contains(signal), !spent.contains(signal) else { return false }
        let at = max(now, (lastAttemptAt ?? -.infinity) + policy.spacing)
        if let due = nextAttemptAt, due <= at { return false }
        spent.insert(signal)
        nextAttemptAt = at
        pendingWhy = signal.rawValue
        return true
    }

    /// The attempt to make now: the scheduled one once it is due, or one the owner forces (`forced`: its reason).
    /// nil when nothing is due.
    mutating func begin(at now: TimeInterval, inFront: Bool, forced: String? = nil) -> Attempt? {
        guard isLost else { return nil }
        if forced == nil {
            guard let due = nextAttemptAt, now >= due - 0.001 else { return nil }
        }
        attempts += 1
        let why = forced ?? pendingWhy
        if why == MicReacquire.timer { spent = [] }
        pendingWhy = MicReacquire.timer
        lastAttemptAt = now
        nextAttemptAt = nil
        let reset = inFront && policy.resetAfter > 0 && noInputRun > 0 && noInputRun % policy.resetAfter == 0
        return Attempt(number: attempts, why: why, resetSession: reset)
    }

    /// The attempt failed; the next one is scheduled. `noInput`: the session activated but offered no microphone.
    mutating func failed(noInput: Bool, at now: TimeInterval) {
        guard isLost else { return }
        noInputRun = noInput ? noInputRun + 1 : 0
        nextAttemptAt = now + delay(after: attempts)
    }

    /// Recording again, or the user stopped or paused: nothing more is scheduled. Returns how long the
    /// microphone was lost, in milliseconds.
    mutating func end(at now: TimeInterval) -> Int64 {
        let lost = lostMs(at: now)
        lostAt = nil
        nextAttemptAt = nil
        lastAttemptAt = nil
        pendingWhy = MicReacquire.timer
        spent = []
        noInputRun = 0
        return lost
    }

    // MARK: What gets written down and said

    static func failedLine(_ attempt: Attempt, _ error: String) -> String {
        "re-acquire failed (\(attempt.why), attempt \(attempt.number)\(attempt.resetSession ? ", session rebuilt" : "")): \(error)"
    }

    static func resumedLine(_ attempt: Attempt, lostMs: Int64) -> String {
        "RESUMED after \(lostMs) ms (\(attempt.why), attempt \(attempt.number)\(attempt.resetSession ? ", session rebuilt" : ""))"
    }

    struct Notice: Equatable {
        let title: String
        let body: String
    }

    /// Shown once the microphone has been gone for `noticeAfter`. It must not promise what iOS will not do:
    /// in front the recorder resumes by itself; in the background it may be suspended first.
    static func notice(reason: String?, background: Bool) -> Notice {
        let why = reason.map { " (\($0))" } ?? ""
        if background {
            return Notice(title: "Recording paused — open Parley",
                          body: "Nothing is being recorded: Parley lost the microphone\(why). iOS may not give it back while Parley is in the background. Open Parley to resume.")
        }
        return Notice(title: "Recording paused",
                      body: "Nothing is being recorded: something else has the microphone\(why). Parley keeps trying and resumes by itself when it is free.")
    }

    /// Scheduled with iOS when the microphone is lost, so it is delivered even if the app has been suspended.
    static let reminder = Notice(title: "Still not recording",
                                 body: "Parley has been without the microphone for 2 minutes. Open Parley to check the recording.")

    static let noticeAfter: TimeInterval = 15
    static let reminderAfter: TimeInterval = 120
}
