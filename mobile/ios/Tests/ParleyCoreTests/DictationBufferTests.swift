import XCTest
@testable import ParleyCore

final class DictationBufferTests: XCTestCase {
    private func push(_ buffer: DictationBuffer, _ n: Int, value: Float = 0.5) {
        Array(repeating: value, count: n).withUnsafeBufferPointer { buffer.append($0, rate: 44100) }
    }

    func testBacklogThenLiveAndTail() throws {
        let buffer = DictationBuffer()
        push(buffer, 882 * 250)
        for i in 1...250 {
            let frame = try XCTUnwrap(buffer.frame(i))
            XCTAssertEqual(frame.count, 644)
            XCTAssertEqual(Array(frame.prefix(6)), [0, 0, 0, UInt8(i), 0, 64])
        }
        XCTAssertNil(buffer.frame(251))
        buffer.acknowledge(245)
        buffer.acknowledge(200)
        XCTAssertEqual(buffer.resumeFrom, 246)
        XCTAssertNotNil(buffer.frame(buffer.resumeFrom))
        push(buffer, 881)
        push(buffer, 2)
        XCTAssertNotNil(buffer.frame(251))
        buffer.flush()
        XCTAssertEqual(buffer.last, 252)
        XCTAssertEqual(buffer.frame(252)?.last, 0)
        XCTAssertTrue(buffer.restart())
        XCTAssertEqual(buffer.resumeFrom, 1)
        XCTAssertNotNil(buffer.frame(1))
    }

    func testCap() {
        let buffer = DictationBuffer(capacity: 2)
        push(buffer, 882 * 5)
        XCTAssertEqual(buffer.dropped, 3)
        XCTAssertFalse(buffer.restart())
        XCTAssertNil(buffer.frame(3))
        XCTAssertEqual(buffer.frame(4)?[3], 4)
        XCTAssertEqual(buffer.frame(5)?[3], 5)
    }

    func testHealthyTwelveAndTwentyMinutes() {
        let buffer = DictationBuffer()
        let second = Array(repeating: Float(0.1), count: 16000)
        for index in 1...1200 {
            second.withUnsafeBufferPointer { buffer.append($0, rate: 16000) }
            if index <= 900 { buffer.acknowledge(buffer.last) }
            if index == 720 {
                XCTAssertEqual(buffer.last, 36000)
                XCTAssertNil(buffer.frame(1))
                XCTAssertFalse(buffer.needsClip)
                XCTAssertEqual(buffer.dropped, 0)
            }
            XCTAssertEqual(buffer.needsClip, index >= 900)
        }
        XCTAssertEqual(buffer.last, 60000)
        XCTAssertEqual(buffer.dropped, 0)
    }

    func testEarlyRestartAndPartialAcknowledgement() {
        let buffer = DictationBuffer(capacity: 2)
        push(buffer, 882)
        XCTAssertFalse(buffer.needsRestart(hello: 0, connectedBefore: false))
        XCTAssertTrue(buffer.needsRestart(hello: 0, connectedBefore: true))
        XCTAssertFalse(buffer.needsRestart(hello: 1, connectedBefore: true))
        buffer.acknowledge(1)
        push(buffer, 882 * 3)
        XCTAssertEqual(buffer.dropped, 1)
        XCTAssertTrue(buffer.needsClip)
    }

    func testAdmissionWithBasePath() throws {
        let url = try XCTUnwrap(URL(string: "https://example.org/parley/api/rtc/dictation"))
        let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: 204, httpVersion: nil,
            headerFields: ["Set-Cookie": "dictation=abc; Path=/api/rtc/dictation; HttpOnly; Secure"]))
        let request = try DictationAdmission.upgrade(endpoint: url, response: response)
        XCTAssertEqual(request.url?.absoluteString, "wss://example.org/parley/api/rtc/dictation")
        XCTAssertFalse(request.httpShouldHandleCookies)
        XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "dictation=abc")
    }
}

extension DictationBufferTests {
    @MainActor
    func testDisappearBeforeStart() async {
        let mic = DictationStart()
        var starts = 0
        mic.schedule { starts += 1 }
        mic.cancel()
        mic.schedule { starts += 1 }
        mic.schedule { starts += 1 }
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(starts, 1)
    }
}

extension DictationBufferTests {
    func testFinishAfterEditSkipsUpload() {
        XCTAssertEqual(DictationFinish.timeout, .seconds(10))
        XCTAssertEqual(DictationFinish.action(words: nil, wanted: false), .ignore)
        XCTAssertEqual(DictationFinish.action(words: "late", wanted: false), .ignore)
        XCTAssertEqual(DictationFinish.action(words: nil, wanted: true), .upload)
        XCTAssertEqual(DictationFinish.action(words: "done", wanted: true), .replace("done"))
    }
}
