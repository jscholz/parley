import AVFoundation
import XCTest
@testable import ParleyCore

final class DictationPCMTests: XCTestCase {
    func testRouteChangeFiltersAboveNyquistAndKeepsSequence() throws {
        let ring = DictationBuffer()
        for rate in [44100.0, 48000.0] {
            let format = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate,
                                                     channels: 2, interleaved: true))
            let source = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(rate)))
            source.frameLength = source.frameCapacity
            let samples = try XCTUnwrap(source.int16ChannelData?[0])
            for i in 0..<Int(rate) {
                let hz = i < Int(rate / 2) ? 1000.0 : 12000.0
                samples[i * 2] = Int16(20000 * sin(2 * Double.pi * hz * Double(i) / rate))
                samples[i * 2 + 1] = samples[i * 2]
            }
            let copy = try XCTUnwrap(DictationPCM.copy(source))
            samples[2] = 0
            XCTAssertNotEqual(copy.int16ChannelData?[0][2], 0)
            let converter = try DictationPCM(input: format)
            let output = try converter.convert(copy)
            XCTAssertGreaterThan(output.frameLength, 14000)  // the system converter holds back about a thousand frames until drained
            let mono = try XCTUnwrap(output.floatChannelData?[0])
            XCTAssertTrue((1000..<6000).contains { abs(mono[$0]) > 0.3 })
            XCTAssertTrue((9500..<14500).allSatisfy { abs(mono[$0]) < 0.05 })
            for block in [output, try converter.convert(nil)] {
                let ptr = try XCTUnwrap(block.floatChannelData?[0])
                ring.append(UnsafeBufferPointer(start: ptr, count: Int(block.frameLength)), rate: 16000)
            }
        }
        XCTAssertTrue((99...101).contains(ring.last))
        XCTAssertEqual(ring.frame(51)?[3], 51)
    }
}

extension DictationPCMTests {
    func testCueDurationAndLevel() throws {
        for start in [true, false] {
            let data = DictationCueData.wav(start: start)
            let player = try AVAudioPlayer(data: data)
            XCTAssertEqual(player.duration, start ? 0.138 : 0.094, accuracy: 0.001)
            let peak = data.dropFirst(44).withUnsafeBytes { raw in
                (0..<(raw.count / 2)).map { abs(Int(raw.loadUnaligned(fromByteOffset: $0 * 2, as: Int16.self))) }.max()
            }
            XCTAssertTrue((5000...9000).contains(try XCTUnwrap(peak)))
        }
    }
}
