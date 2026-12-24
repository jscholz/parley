import XCTest
@testable import ParleyCore

final class EchoProbeTests: XCTestCase {
    func testSignal() throws {
        XCTAssertNil(EchoSignal.padded(Data(count: 160000)))
        let pad = Data(count: 32000)
        let speech = Data(repeating: 42, count: 352000)
        let signal = try XCTUnwrap(EchoSignal.padded(Data(count: 20) + speech + pad))
        XCTAssertEqual(signal, pad + speech.prefix(288000) + pad)
        let local = EchoSignal.local(signal)
        XCTAssertEqual(local.prefix(9600), Data(count: 9600))
        XCTAssertEqual(local.dropFirst(9600).prefix(16), local.dropFirst(9632).prefix(16))
        XCTAssertTrue(local[9600..<14400].contains { $0 != 0 })
        XCTAssertEqual(local.dropFirst(14400), signal.dropFirst(14400))
        let wav = EchoSignal.wav(signal)
        XCTAssertEqual(wav.prefix(4), Data("RIFF".utf8))
        XCTAssertEqual(wav.dropFirst(44), signal)
    }

    func testResults() throws {
        XCTAssertEqual(EchoVariant.allCases.map { $0.rawValue }, ["A","F","J","H","H2","G","I","B","D","C","E"])
        let body = #"{"F":{"passages":[{"converge_s":2.25},{"converge_s":0},{"converge_s":null}]},"D":{"device":{"variant":"D","ok":false,"step":"tap","mode":"videoChat","input":"mic","output":"speaker","ios":"26","volume":0.4,"sampleRate":48000,"channels":4}}}"#
        let rows = try JSONDecoder().decode([String: EchoResult].self, from: Data(body.utf8))
        XCTAssertEqual(rows["F"]?.passages?.map { $0.label }, ["2.25 s", "0.0 s", "did not converge"])
        XCTAssertEqual(rows["D"]?.device?.ok, false)
    }

    func testComparison() throws {
        let segment = EchoResult.Segment(level: -50, above_noise: 5, coherence: 0.2, erle: 30.9)
        let row = EchoResult(overall: segment, first: segment, steady: segment, noise: -55, delay_ms: 70, lag_source: "D", device: nil)
        XCTAssertEqual(EchoVariant.A.comparison(row), "31 dB below unprocessed")
        XCTAssertEqual(EchoVariant.D.comparison(row), "Unprocessed baseline")
    }
}
