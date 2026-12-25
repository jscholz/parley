import XCTest
@testable import ParleyCore

final class ChimeTests: XCTestCase {
    // feedback.ts: 44,100 Hz, scale 8, sine oscillators, exponential ramps to/from 0.001.
    // listening: 180 ms. 440 Hz at 0–70 ms, 523 Hz at 80–160 ms. Both attack for
    // 30 ms, to 0.05*8 and 0.06*8. PCM peaks before playback volume: 12903 and 15509.
    func testListening() {
        let pcm = Chime.samples(.listening, 44100)
        XCTAssertEqual(pcm.count, 7938)
        let first = pcm[0..<3087]
        let second = pcm[3528..<7056]
        XCTAssertEqual(peak(first), 12903)
        XCTAssertEqual(peak(second), 15509)
        XCTAssertEqual(dominantHz(first), 440)
        XCTAssertEqual(dominantHz(second), 523)
        XCTAssertTrue(pcm[3087..<3528].allSatisfy { $0 == 0 })
        XCTAssertTrue(pcm[7056...].allSatisfy { $0 == 0 })
        // Check both sides of each attack peak, including the second oscillator's phase reset.
        XCTAssertEqual([pcm[441], pcm[1323], pcm[2866]], [141, 12465, -39])
        XCTAssertEqual([pcm[3969], pcm[4851], pcm[5733]], [254, -14624, 1076])
    }

    // send: 100 ms. Linear 800–1200 Hz over 40 ms, then hold to 80 ms.
    // Gain decays from 0.08*8 over 80 ms. PCM peak 20432, strongest bin 870 Hz.
    func testSend() {
        let pcm = Chime.samples(.send, 44100)
        XCTAssertEqual(pcm.count, 4410)
        XCTAssertEqual(peak(pcm[...]), 20432)
        XCTAssertEqual(dominantHz(pcm[...]), 870)
        XCTAssertEqual([pcm[441], pcm[1323], pcm[2205]], [66, 39, -10])
        XCTAssertTrue(pcm[3528...].allSatisfy { $0 == 0 })
    }

    // Call cues (feedback.ts callCueNotes / scheduleCallCue): sine notes, 12 ms linear fade in, 35 ms fade out,
    // peak 0.063 (about −24 dBFS): 0.063 * 32767 = 2064.
    func testCallCues() {
        let handover = CallCue.handover.samples(44100)
        XCTAssertEqual(handover.count, 6615)                      // 150 ms
        XCTAssertEqual(Double(peak(handover[...])), 2064, accuracy: 2)
        XCTAssertEqual(handover.first, 0)
        XCTAssertLessThan(abs(Int(handover.last ?? 0)), 30, "faded out, no click")
        XCTAssertGreaterThan(power(handover[...], 294), 50 * power(handover[...], 494))

        let answer = CallCue.answer.samples(44100)
        XCTAssertEqual(answer.count, 7938)                        // 2 × 90 ms
        let low = answer[0..<3969], high = answer[3969...]
        XCTAssertEqual(Double(peak(low)), 2064, accuracy: 2)
        XCTAssertEqual(Double(peak(high)), 2064, accuracy: 2)
        XCTAssertGreaterThan(power(low, 494), 50 * power(low, 659))
        XCTAssertGreaterThan(power(high, 659), 50 * power(high, 494))
        XCTAssertEqual(answer[3969], 0, "the second note starts silent")
        XCTAssertLessThan(abs(Int(answer[3968])), 30, "the first note ends faded out")
        // Under −23 dBFS everywhere: well below speech.
        XCTAssertLessThan(peak(answer[...]), 2320)
    }

    private func power(_ samples: ArraySlice<Int16>, _ hz: Double) -> Double {
        let coefficient = 2 * cos(2 * Double.pi * hz / 44100)
        var a = 0.0
        var b = 0.0
        for sample in samples {
            let next = Double(sample) + coefficient * a - b
            b = a
            a = next
        }
        return a * a + b * b - coefficient * a * b
    }

    private func peak(_ samples: ArraySlice<Int16>) -> Int {
        samples.reduce(0) { max($0, abs(Int($1))) }
    }

    // Goertzel power in 1 Hz bins across the cue band.
    private func dominantHz(_ samples: ArraySlice<Int16>) -> Int {
        var best = 0
        var strongest = 0.0
        for hz in 300...1300 {
            let coefficient = 2 * cos(2 * Double.pi * Double(hz) / 44100)
            var a = 0.0
            var b = 0.0
            for sample in samples {
                let next = Double(sample) + coefficient * a - b
                b = a
                a = next
            }
            let power = a * a + b * b - coefficient * a * b
            if power > strongest {
                strongest = power
                best = hz
            }
        }
        return best
    }
}
