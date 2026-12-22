import XCTest
@testable import ParleyCore
#if canImport(AVFAudio)
import AVFAudio
#endif

final class MeetingPlayoutTests: XCTestCase {
    private func signal(_ frame: Int) -> [Int16] {
        (0..<480).map { i in
            let n = frame * 480 + i
            return Int16(truncatingIfNeeded: n * n * 17 + 137 * n + 1237)
        }
    }

    private func packet(_ id: UInt32, _ samples: [Int16]) -> Data {
        var bytes = withUnsafeBytes(of: id.bigEndian) { Data($0) }
        for sample in samples {
            withUnsafeBytes(of: sample.littleEndian) { bytes.append(contentsOf: $0) }
        }
        return bytes
    }

    private func floats(_ samples: [Int16]) -> [Float] {
        samples.map { Float($0) / 32768 }
    }

    private func pull(_ fifo: MeetingPlayout, _ n: Int, at sample: Int = 0) -> [Float] {
        var out = [Float](repeating: .nan, count: n)
        out.withUnsafeMutableBufferPointer { fifo.render($0, at: Double(sample) / 24000) }
        return out
    }

    func testJitterAndBurst() {
        let fifo = MeetingPlayout()
        fifo.begin(258, ack: true)
        var clock = 0
        for (i, ms) in [0, 24, 40, 65, 80].enumerated() {
            let n = ms * 24 - clock
            XCTAssertTrue(pull(fifo, n, at: clock).allSatisfy { $0 == 0 })
            clock += n
            fifo.append(packet(258, signal(i)))
        }
        var rendered = pull(fifo, 2201, at: clock)
        fifo.begin(259)
        for i in 5..<25 { fifo.append(packet(259, signal(i))) }
        fifo.finish(259)
        rendered += pull(fifo, 25 * 480 - rendered.count, at: clock + rendered.count)
        XCTAssertEqual(rendered, floats((0..<25).flatMap { signal($0) }))
        let positions = fifo.positions()
        XCTAssertEqual(positions.map(\.played), [2400, 9600])
        XCTAssertEqual(positions.map(\.queued), [0, 0])
        XCTAssertEqual(positions.first?.end ?? 0, 0.18, accuracy: 0.000001)
        XCTAssertEqual(fifo.drops, 0)
        XCTAssertEqual(fifo.underruns, 0)
    }

    func testOrderedNetworkJitter() {
        let fifo = MeetingPlayout()
        let delays = [150, 0, 27, 130, 44, 80, 3, 112]
        var now = 0
        var timeline = [Float]()
        for i in 0..<40 {
            let arrival = max(now, 480 * i + delays[i % delays.count] * 24)
            timeline += pull(fifo, arrival - now, at: now)
            now = arrival
            if i % 10 == 0 { fifo.begin(UInt32(i / 10 + 1)) }
            fifo.append(packet(UInt32(i / 10 + 1), signal(i)))
        }
        fifo.finish(4)
        let startup = 190 * 24
        timeline += pull(fifo, startup + 40 * 480 - now, at: now)
        XCTAssertEqual(Array(timeline.dropFirst(startup)), floats((0..<40).flatMap { signal($0) }))
        XCTAssertEqual(fifo.underruns, 0)
    }

    func testTimeoutStarvationAndShortEnd() {
        let fifo = MeetingPlayout()
        fifo.begin(1)
        fifo.append(packet(1, signal(0)))
        XCTAssertEqual(pull(fifo, 3840), [Float](repeating: 0, count: 3840))
        XCTAssertEqual(pull(fifo, 490), floats(signal(0)) + [Float](repeating: 0, count: 10))
        XCTAssertTrue(pull(fifo, 9600).allSatisfy { $0 == 0 })
        XCTAssertEqual(fifo.underruns, 1)
        for i in 1...20 { fifo.append(packet(1, signal(i))) }
        fifo.finish(1)
        XCTAssertEqual(pull(fifo, 9601), floats((1...20).flatMap { signal($0) }) + [0])
        fifo.begin(2)
        fifo.append(packet(2, [.min, .max, -1234]))
        fifo.finish(2)
        XCTAssertEqual(pull(fifo, 3), floats([.min, .max, -1234]))
    }

    func testCutPreservesOtherIdsAndEpoch() {
        let fifo = MeetingPlayout(prefillMS: 0)
        fifo.begin(1)
        fifo.append(packet(1, signal(1)))
        XCTAssertEqual(pull(fifo, 37), Array(floats(signal(1)).prefix(37)))
        fifo.begin(2)
        fifo.append(packet(2, signal(2)))
        fifo.cut(1)
        XCTAssertEqual(fifo.cancelledSamples, 443)
        fifo.append(packet(1, signal(3)))
        XCTAssertEqual(fifo.drops, 1)
        XCTAssertEqual(pull(fifo, 480), floats(signal(2)))
        XCTAssertEqual(fifo.positions().map(\.played), [37, 480])
        fifo.reset()
        XCTAssertTrue(fifo.positions().isEmpty)
        fifo.begin(1)
        fifo.append(packet(1, signal(4)))
        XCTAssertEqual(pull(fifo, 480), floats(signal(4)))
    }

    func testOverflowSkipsPartiallyRenderedHead() {
        let fifo = MeetingPlayout(prefillMS: 0, capacity: 3)
        fifo.begin(1)
        for i in 0...2 { fifo.append(packet(1, signal(i))) }
        let first = pull(fifo, 31)
        for i in 3...4 { fifo.append(packet(1, signal(i))) }
        XCTAssertEqual(fifo.drops, 2)
        XCTAssertEqual(first + pull(fifo, 1440 - 31), floats([0, 3, 4].flatMap { signal($0) }))
    }

    #if canImport(AVFAudio)
    func testOfflineMixer() throws {
        for rate in [24000.0, 48000.0] {
            let reference = try offline(rate, reference: true)
            let actual = try offline(rate, reference: false)
            XCTAssertEqual(actual.count, reference.count)
            XCTAssertGreaterThan(reference.map { abs($0) }.max() ?? 0, 0.5)
            XCTAssertLessThan(zip(actual, reference).map { abs($0 - $1) }.max() ?? 1, 0.0001)
            if rate == 24000 {
                XCTAssertEqual(Array(actual.prefix(4800)), floats((0..<10).flatMap { signal($0) }))
            }
        }
    }

    private func offline(_ rate: Double, reference: Bool) throws -> [Float] {
        let engine = AVAudioEngine()
        let fifo = MeetingPlayout()
        let player = AVAudioPlayerNode()
        let node: AVAudioNode = reference ? player : fifo.source()
        engine.attach(node)
        let format = MeetingPlayout.format
        engine.connect(node, to: engine.mainMixerNode, format: format)
        let output = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1))
        // VERIFY-COMPILE: Confirm offline mixer conversion and source/player latency parity on macOS.
        try engine.enableManualRenderingMode(.offline, format: output, maximumFrameCount: 128)
        try engine.start()
        defer { engine.stop() }
        if reference {
            let samples = floats((0..<10).flatMap { signal($0) })
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 4800))
            buffer.frameLength = 4800
            samples.withUnsafeBufferPointer {
                buffer.floatChannelData![0].update(from: $0.baseAddress!, count: 4800)
            }
            player.scheduleBuffer(buffer, completionHandler: nil)
            player.play()
        } else {
            fifo.begin(1)
            for i in 0..<5 { fifo.append(packet(1, signal(i))) }
            fifo.begin(2)
            fifo.append(packet(2, signal(90)))
        }
        let block = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: output, frameCapacity: 128))
        var rendered = [Float]()
        for ms in [24, 40, 65, 80, 240] {
            let target = Int(rate) * ms / 1000
            while rendered.count < target {
                let n = AVAudioFrameCount(min(128, target - rendered.count))
                let status = try engine.renderOffline(n, to: block)
                guard status == .success, block.frameLength == n else {
                    XCTFail("offline render failed at sample \(rendered.count): \(status)")
                    return rendered
                }
                rendered += Array(UnsafeBufferPointer(start: block.floatChannelData![0], count: Int(n)))
            }
            if !reference && ms == 65 {
                fifo.begin(3)
                for i in 5..<10 { fifo.append(packet(3, signal(i))) }
                fifo.cut(2)
                fifo.finish(3)
            }
        }
        return rendered
    }
    #endif
}
