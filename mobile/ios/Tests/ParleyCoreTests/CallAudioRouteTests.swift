import XCTest
@testable import ParleyCore

final class CallAudioRouteTests: XCTestCase {
    func testPorts() {
        let groups: [(CallAudioOutput, [CallAudioPort])] = [
            (.speaker, [.builtInSpeaker]), (.receiver, [.builtInReceiver]),
            (.headphones, [.headphones, .headsetMic, .usbAudio, .lineOut]),
            (.bluetooth, [.bluetoothA2DP, .bluetoothHFP, .bluetoothLE]), (.other, [.airPlay])
        ]
        for (output, ports) in groups {
            for port in ports { XCTAssertEqual(CallAudioOutput(port: port), output) }
        }
    }

    func testOnlyStableChangesAreDue() {
        var route = CallAudioRoute()
        XCTAssertTrue(route.observe(.speaker, now: 0))
        XCTAssertFalse(route.observe(.speaker, now: 100_000_000))
        XCTAssertNil(route.due(now: 299_999_999))
        XCTAssertEqual(route.due(now: 300_000_000), .speaker)
        route.finish(sent: true)
        XCTAssertFalse(route.observe(.speaker, now: 310_000_000))
        XCTAssertTrue(route.observe(.receiver, now: 320_000_000))
        XCTAssertFalse(route.observe(.speaker, now: 350_000_000))
        XCTAssertNil(route.due(now: 650_000_000))
        XCTAssertTrue(route.observe(.bluetooth, now: 700_000_000))
        XCTAssertTrue(route.observe(.headphones, now: 800_000_000))
        XCTAssertNil(route.due(now: 1_000_000_000))
        XCTAssertEqual(route.due(now: 1_100_000_000), .headphones)
        route.finish(sent: false)
        XCTAssertTrue(route.observe(.headphones, now: 1_200_000_000))
    }
}
