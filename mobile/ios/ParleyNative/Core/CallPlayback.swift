import Foundation

/// Playback reports for a Realtime call, the same messages as the web client (src/audio/realtime/playback.ts,
/// pinned by test/realtime-playback.test.ts and ported case for case in CallPlaybackTests). The bridge marks a
/// reply's audio as it leaves, every 200 ms and when its queue drains (`live-playout`: reply_id, sent_ms,
/// at_sample); the phone answers with how much of the reply has been heard (`live-playback`), which the bridge
/// forwards to the voice server as `sage.playback`. The server's self-speech filter (the agent's own words heard back
/// by the mic) works from what was actually played; without these reports it falls back to text alone.
///
/// WebRTC plays the remote track itself here, with no media element whose clock could be read, so what has been
/// heard is estimated on the marker's clock: the audio sent by the marker, less the receiver's jitter-buffer delay,
/// plus the time since the marker, never more than was sent. `played_ms` and `at_sample` of one report always describe
/// the same instant. Pure: CallSession feeds it markers, stats and the clock.
struct CallPlaybackReports {
    struct Report: Equatable {
        let reply: String
        let played: Int
        let sample: Int
        let queued: Int
    }

    /// The bridge marks every 200 ms of a streaming reply. A marker followed by none for longer than that is the
    /// last one (the queue drained), so only then is the whole reply reported as heard.
    static let markerIntervalMs = 200

    private(set) var reply = ""
    private var sample: Int?
    private var lastSent = 0
    private var marked: TimeInterval = 0
    private var delay = 0.0
    private var reported = 0
    private var finished = false

    /// The mic's sample clock (24 kHz) at `now`, carried forward from the last marker's.
    func inputSample(at now: TimeInterval) -> Int {
        (sample ?? 0) + Int((max(0, now - marked) * 24_000).rounded())
    }

    /// Heard by `now`: sent by the marker, less the jitter delay, plus the time since; at most what was sent.
    private func heard(at now: TimeInterval) -> Int {
        let estimate = Double(lastSent) - delay + max(0, now - marked) * 1000
        guard estimate.isFinite else { return reported }
        return max(0, min(lastSent, Int(estimate.rounded())))
    }

    /// A `live-playout` marker. Returns the report to send now (nil when nothing new was heard) and after how many
    /// milliseconds to call `drained` if no newer marker comes first. A malformed marker (empty id, negative values)
    /// is ignored and changes nothing.
    mutating func playout(reply id: String, sentMs: Int, atSample: Int, delayMs: Double,
                          now: TimeInterval) -> (report: Report?, retryMs: Int?) {
        guard !id.isEmpty, sentMs >= 0, atSample >= 0, now.isFinite else { return (nil, nil) }
        if reply != id {
            reply = id
            reported = 0
        }
        finished = false
        sample = atSample
        lastSent = sentMs
        marked = now
        delay = delayMs.isFinite ? min(max(0, delayMs), 10_000) : 0
        let report = progress(heard(at: now), now: now)
        let buffered = Int(delay.rounded()) + 20
        return (report, max(buffered, Self.markerIntervalMs + 20))
    }

    /// No marker came after the last one for longer than the marker interval: the bridge's queue drained and the
    /// jitter buffer has played out, so the whole reply has been heard. Nil when a newer marker or another reply
    /// came meanwhile, or nothing new was heard.
    mutating func drained(reply id: String, sentMs: Int, now: TimeInterval) -> Report? {
        guard !reply.isEmpty, reply == id, sentMs == lastSent, !finished else { return nil }
        finished = true
        return progress(lastSent, now: now)
    }

    /// `live-interrupted`: what of the cut reply had been heard at that moment. A reconnect (`interrupted: false`)
    /// says nothing. Either way the reply is forgotten, and a reply that already played out has nothing to report.
    mutating func stop(interrupted: Bool, now: TimeInterval) -> Report? {
        defer { reply = ""; finished = false }
        guard interrupted, !reply.isEmpty, !finished, sample != nil, now.isFinite else { return nil }
        let played = max(reported, heard(at: now))
        return Report(reply: reply, played: played, sample: inputSample(at: now), queued: 0)
    }

    private mutating func progress(_ played: Int, now: TimeInterval) -> Report? {
        guard played > reported else { return nil }
        reported = played
        return Report(reply: reply, played: played, sample: inputSample(at: now), queued: max(0, lastSent - played))
    }
}
