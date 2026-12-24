import Foundation
import XCTest
@testable import ParleyCore

final class VoiceProtocolTests: XCTestCase {
    func testSharedFrames() throws {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        let data = try Data(contentsOf: root.appendingPathComponent("contracts/voice-events-fixtures.json"))
        let cases = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)
        for fixture in cases {
            let name = try XCTUnwrap(fixture["name"] as? String)
            let transport = try XCTUnwrap(VoiceProtocol.Transport(rawValue: fixture["transport"] as? String ?? ""))
            let wire = try JSONSerialization.data(withJSONObject: XCTUnwrap(fixture["wire"]), options: .fragmentsAllowed)
            if let expected = fixture["received"] as? NSDictionary {
                let event = try XCTUnwrap(VoiceProtocol.decode(wire, transport: transport, policy: .receiving))
                XCTAssertEqual(event.object as NSDictionary, expected, name)
            }
            do {
                let event = try VoiceProtocol.decode(wire, transport: transport)
                XCTAssertNil(fixture["error"], name)
                if fixture["decoded"] is NSNull {
                    XCTAssertNil(event, name)
                    continue
                }
                let expected = try XCTUnwrap(fixture["decoded"] as? NSDictionary, name)
                let decoded = try XCTUnwrap(event, name)
                XCTAssertEqual(decoded.object as NSDictionary, expected, name)
                if fixture["direction"] as? String == "bridge" {
                    let received = try VoiceProtocol.decode(wire, transport: transport, policy: .receiving)
                    XCTAssertEqual(try XCTUnwrap(received).object as NSDictionary, expected, name)
                }
                let encoded = try JSONSerialization.jsonObject(with: decoded.encode(transport: transport))
                XCTAssertEqual(encoded as? NSDictionary, expected, name)
            } catch let error as VoiceProtocol.Failure {
                XCTAssertEqual(error.rawValue, fixture["error"] as? String, name)
            }
        }
    }

    func testReceivingKeepsTerminalStateAndIgnoresBadDetail() throws {
        let wire = Data(#"{"type":"live-state","state":"ended","detail":42}"#.utf8)
        XCTAssertThrowsError(try VoiceProtocol.decode(wire, transport: .socket))
        let event = try XCTUnwrap(VoiceProtocol.decode(wire, transport: .socket, policy: .receiving))
        XCTAssertEqual(event.state, "ended")
        XCTAssertNil(event.detail)
    }

    func testEventAcrossActors() {
        func requiresSendable<T: Sendable>(_ type: T.Type) {}
        requiresSendable(VoiceProtocol.self)
    }

    func testStrictEncoding() throws {
        XCTAssertThrowsError(try VoiceProtocol.playback(0, played: 1, sample: 0, queued: 0).encode(transport: .socket))
        XCTAssertThrowsError(try VoiceProtocol.playback(1, played: -1, sample: 0, queued: 0).encode(transport: .socket))
        XCTAssertThrowsError(try VoiceProtocol.playback(1, played: 1, sample: 0, queued: 0).encode(transport: .dc))
        let wire = Data(#"{"type":"ready","speak_control":1}"#.utf8)
        let event = try XCTUnwrap(VoiceProtocol.decode(wire, transport: .socket, policy: .receiving))
        XCTAssertTrue(event.speakControl)
        XCTAssertThrowsError(try event.encode(transport: .socket))
    }

    func testPrimitiveSocketErrorsRemainRetryable() {
        for json in [#""ok""#, "123", "true", "null"] {
            XCTAssertThrowsError(try VoiceProtocol.decode(Data(json.utf8), transport: .socket, policy: .receiving)) {
                XCTAssertFalse($0 is VoiceProtocol.Failure)
            }
        }
        XCTAssertThrowsError(try VoiceProtocol.decode(Data("[]".utf8), transport: .socket, policy: .receiving)) {
            XCTAssertEqual($0 as? VoiceProtocol.Failure, .invalid)
        }
    }

    func testOnlyStateReconnectCutsPlayout() throws {
        for type in ["live-state", "live-delegation", "live-recording", "live-camera", "link-quality", "ready"] {
            let wire = try JSONSerialization.data(withJSONObject: ["type": type, "state": "reconnecting"])
            let event = try XCTUnwrap(VoiceProtocol.decode(wire, transport: .socket, policy: .receiving))
            XCTAssertEqual(event.isReconnecting, type == "live-state")
        }
    }

    func testIntegralFloat() throws {
        let wire = Data(#"{"type":"live-reply","reply_id":1.0}"#.utf8)
        let event = try XCTUnwrap(VoiceProtocol.decode(wire, transport: .socket))
        XCTAssertEqual(event.replyID, 1)
        XCTAssertTrue(type(of: try XCTUnwrap(event.object["reply_id"])) == Int.self)
    }

    func testPhoneControls() throws {
        let start = VoiceProtocol.start(profile: ["meetingAgentSpeak": "free"], meeting: "test",
                                        capture: "cap_1_abcdef", chat: "c", muted: true, offset: nil, echoCancelled: false)
        XCTAssertNil(start.object["recorder_ms"])
        XCTAssertEqual(start.object["liveCallSave"] as? String, "off")
        for event in [start, .mute(false), .speak("addressed"), .photo(Data([255])), .photoOff,
                      .playback(1, played: 20, sample: 480, queued: 0)] {
            let decoded = try XCTUnwrap(VoiceProtocol.decode(event.encode(transport: .socket), transport: .socket))
            XCTAssertEqual(decoded.object as NSDictionary, event.object as NSDictionary)
        }
    }
}
