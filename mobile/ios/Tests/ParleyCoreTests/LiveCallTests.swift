import XCTest
@testable import ParleyCore

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(type, from: Data(json.utf8))
}

final class CallStyleTests: XCTestCase {
    func testDuplexOnlyNeedsNoTranscriber() throws {
        let caps = try decode(CallCapabilities.self, #"{"live":{"configured":true},"stt":null,"tts":null}"#)
        let styles = CallCapabilities.styles(caps)
        XCTAssertEqual(styles, [.duplex])
        XCTAssertEqual(CallStyle.streaming.resolved(in: styles), .duplex)
        XCTAssertEqual(CallStyle.turnBased.resolved(in: styles), .duplex)
    }

    func testSpeechCapabilitiesAndOrder() throws {
        func available(_ caps: [String], live: Bool) -> [CallStyle] {
            CallCapabilities.styles(CallCapabilities(tts: nil, stt: .init(capabilities: caps), live: .init(configured: live)))
        }
        XCTAssertEqual(available(["live", "batch"], live: true), CallStyle.allCases)
        XCTAssertEqual(available(["batch"], live: false), [.turnBased])
        XCTAssertEqual(available(["live"], live: false), [.streaming])
        XCTAssertEqual(available([], live: false), [])
        XCTAssertEqual(CallCapabilities.styles(nil), [.turnBased, .streaming])
    }

    func testLegacyAndUnavailablePreference() {
        XCTAssertEqual(CallStyle.legacy([:]), .streaming)
        XCTAssertEqual(CallStyle.legacy(["realtime": false]), .turnBased)
        XCTAssertEqual(CallStyle.legacy(["realtime": false, "liveVoice": true]), .duplex)
        XCTAssertEqual(CallStyle.duplex.resolved(in: [.turnBased, .streaming]), .streaming)
        XCTAssertEqual(CallStyle.streaming.resolved(in: [.turnBased, .duplex]), .turnBased)
        XCTAssertEqual(CallStyle.turnBased.resolved(in: [.streaming, .duplex]), .streaming)
        XCTAssertEqual(CallStyle.duplex.resolved(in: []), .duplex)
    }

    func testOfferRouting() throws {
        let live = try XCTUnwrap(CallStyle.duplex.offer(sdp: "s", chatID: "parley:x", serverVoice: false, voice: "v", keyterms: []))
        XCTAssertTrue(JSONSerialization.isValidJSONObject(live))
        XCTAssertEqual(live["mode"] as? String, "live")
        XCTAssertEqual(live["chat_id"] as? String, "parley:x")
        XCTAssertEqual(live["sdp"] as? String, "s")
        XCTAssertEqual(live["type"] as? String, "offer")
        XCTAssertNil(live["voice"])
        XCTAssertNil(CallStyle.turnBased.mode(serverVoice: true))
        XCTAssertEqual(CallStyle.streaming.mode(serverVoice: true), "talk")
        XCTAssertEqual(CallStyle.streaming.mode(serverVoice: false), "stream")
    }

    func testServerVoiceMustBelongToCurrentProvider() throws {
        let caps = try decode(CallCapabilities.self, #"{"live":{"configured":true},"tts":{"provider":"p","voices":[{"id":"one"}]}}"#)
        XCTAssertEqual(caps.voice(defaultVoice: "aura", choices: ["p": "one"]), "one")
        XCTAssertEqual(caps.voice(defaultVoice: "aura", choices: ["p": "two"]), "")
    }

    func testBatchReadsOneFreshReplyInItsOwnChat() throws {
        var reply = RecordedReply()
        reply.expect()
        let replay = try decode(Envelope.self, #"{"type":"reply_final","chat_id":"c","text":"old","_replay":true}"#)
        let delta = try decode(Envelope.self, #"{"type":"reply_delta","chat_id":"c","text":"new"}"#)
        let final = try decode(Envelope.self, #"{"type":"reply_final","chat_id":"c","text":""}"#)
        XCTAssertNil(reply.receive(replay, chatID: "c"))
        XCTAssertNil(reply.receive(delta, chatID: "c"))
        XCTAssertNil(reply.receive(final, chatID: "d"))
        XCTAssertEqual(reply.receive(final, chatID: "c"), "new")
        XCTAssertNil(reply.receive(final, chatID: "c"))
    }

    func testBatchTurnRequiresSpeechAndSilence() {
        var turn = RecordedTurn()
        let now = Date()
        XCTAssertFalse(turn.sample(0, at: now, silence: 2))
        XCTAssertFalse(turn.sample(0.5, at: now, silence: 2))
        XCTAssertFalse(turn.sample(0, at: now + 1, silence: 2))
        XCTAssertFalse(turn.sample(0, at: now + 3, silence: 0))
        XCTAssertTrue(turn.sample(0, at: now + 3, silence: 2))
    }
}

final class DuplexEnvelopeTests: XCTestCase {
    private var state = LiveCallState()

    @discardableResult
    private func receive(_ json: String) -> String? { state.receive(Data(json.utf8)) }

    func testReadyReconnectAndRecoverableErrors() {
        receive(#"{"type":"live-state","state":"ready"}"#)
        XCTAssertNil(receive(#"{"type":"live-state","state":"error","detail":"temporary"}"#))
        XCTAssertEqual(state.note, "temporary")
        XCTAssertEqual(state.link, .ready)
        receive(#"{"type":"live-state","state":"reconnecting"}"#)
        XCTAssertEqual(state.link, .reconnecting)
        receive(#"{"type":"listening"}"#)
        XCTAssertEqual(state.link, .ready)
        XCTAssertNil(state.note)
    }

    func testFailureTerminatesAndBusyIsDistinct() {
        XCTAssertEqual(receive(#"{"type":"live-state","state":"failed","detail":"busy with other calls"}"#), "busy with other calls")
        XCTAssertTrue(LiveCallState.offerError(503, detail: nil).contains("busy"))
        XCTAssertTrue(LiveCallState.offerError(0, detail: nil).contains("reached"))
        XCTAssertTrue(LiveCallState.offerError(501, detail: nil).contains("configured"))
    }

    func testPartialReplacesAndLateFinalDoesNotClearNewerLine() {
        receive(#"{"type":"live-transcript","item_id":"u","role":"user","text":"Hi","is_final":false}"#)
        receive(#"{"type":"live-transcript","item_id":"u","role":"user","text":"Hi again","is_final":false}"#)
        XCTAssertEqual(state.caption, "You: Hi again")
        receive(#"{"type":"live-transcript","item_id":"a","role":"assistant","text":"Hello","is_final":false}"#)
        receive(#"{"type":"live-transcript","item_id":"u","role":"user","text":"Hi again","is_final":true}"#)
        XCTAssertEqual(state.caption, "Voice: Hello")
        receive(#"{"type":"live-transcript","item_id":"a","role":"assistant","text":"Hello","is_final":true,"interrupted":true}"#)
        XCTAssertEqual(state.caption, "")
    }

    func testInterruptionClearsVoiceOnly() {
        receive(#"{"type":"live-transcript","role":"assistant","text":"Hi","is_final":false}"#)
        receive(#"{"type":"live-interrupted"}"#)
        XCTAssertTrue(state.caption.isEmpty)
        receive(#"{"type":"live-transcript","role":"user","text":"Stop","is_final":false}"#)
        receive(#"{"type":"live-interrupted"}"#)
        XCTAssertEqual(state.caption, "You: Stop")
    }

    func testDelegationAndFailure() {
        receive(#"{"type":"live-delegation","state":"started","request":"check"}"#)
        XCTAssertTrue(state.asking)
        receive(#"{"type":"live-delegation","state":"finished"}"#)
        XCTAssertFalse(state.asking)
        receive(#"{"type":"live-delegation","state":"failed","detail":"timeout"}"#)
        XCTAssertFalse(state.asking)
        XCTAssertEqual(state.note, "timeout")
    }

    func testRecordingAndCameraDrop() {
        XCTAssertEqual(state.recordingLabel, "Starting recording…")
        receive(#"{"type":"live-recording","state":"on","capture_id":"cap_1"}"#)
        XCTAssertEqual(state.recordingLabel, "Recording")
        XCTAssertEqual(state.captureID, "cap_1")
        receive(#"{"type":"link-quality","state":"degraded"}"#)
        XCTAssertTrue(state.poorLink)
        receive(#"{"type":"live-camera","state":"dropped","dropped":10}"#)
        XCTAssertNotNil(state.note)
        receive(#"{"type":"live-recording","state":"off","detail":"storage"}"#)
        XCTAssertEqual(state.recordingLabel, "Not recording: storage")
    }

    func testUnknownAndClassicTranscriptsAreIgnored() {
        receive("bad")
        receive(#"{"type":"live-transcript","role":"tool","text":"stop","is_final":false}"#)
        receive(#"{"type":"transcript","role":"user","text":"stop","is_final":false}"#)
        receive(#"{"type":"live-state","state":"unknown"}"#)
        XCTAssertTrue(state.caption.isEmpty)
        XCTAssertEqual(state.link, .connecting)
    }
}

final class CameraLogicTests: XCTestCase {
    func testWirePiecesReassembleAtExactBoundaryAndBeyond() throws {
        for length in [0, 1, 12_000, 12_001, 60_003] {
            let jpeg = Data(repeating: 255, count: length)
            let pieces = CameraFrames.pieces(jpeg, id: 81)
            XCTAssertEqual(pieces.count, max(1, (length + 11999) / 12000))
            var base64 = ""
            for (part, data) in pieces.enumerated() {
                let item = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
                XCTAssertEqual(item["type"] as? String, "live-frame")
                XCTAssertEqual(item["id"] as? Int, 81)
                XCTAssertEqual(item["part"] as? Int, part)
                XCTAssertEqual(item["parts"] as? Int, pieces.count)
                let fragment = try XCTUnwrap(item["data"] as? String)
                XCTAssertLessThanOrEqual(fragment.count, 16_000)
                XCTAssertLessThan(data.count, 16_384)
                base64 += fragment
            }
            XCTAssertEqual(Data(base64Encoded: base64), jpeg)
        }
        XCTAssertEqual(try JSONSerialization.jsonObject(with: CameraFrames.off) as? [String: String], ["type":"live-camera-off"])
        XCTAssertEqual(CameraFrames.backlogLimit, 262_144)
    }

    func testSizeLimitsAndPortrait() {
        XCTAssertEqual(CameraFrames.outputSize(.init(width: 1280, height: 720)), .init(width: 768, height: 448))
        XCTAssertEqual(CameraFrames.outputSize(.init(width: 720, height: 1280)), .init(width: 448, height: 768))
        XCTAssertEqual(CameraFrames.outputSize(.init(width: 1440, height: 1080)), .init(width: 768, height: 576))
        XCTAssertEqual(CameraFrames.outputSize(.init(width: 320, height: 240)), .init(width: 320, height: 240))
        XCTAssertEqual(CameraFrames.outputSize(.zero), .zero)
    }

    func testStopDuringPermissionAndHangupDuringSwitch() {
        var generation = CameraGeneration()
        let permission = generation.begin()
        generation.stop()
        XCTAssertFalse(generation.accepts(permission))
        let front = generation.begin()
        let back = generation.begin()
        XCTAssertFalse(generation.accepts(front))
        XCTAssertTrue(generation.accepts(back))
        generation.stop()
        XCTAssertFalse(generation.accepts(back))
        let next = generation.begin()
        XCTAssertFalse(generation.accepts(back))
        XCTAssertTrue(generation.accepts(next))
    }

    func testSnapAndClampInAllCorners() {
        let area = SelfViewArea(viewport: .init(width: 390, height: 580), minimized: false)
        for corner in SelfViewArea.Corner.allCases {
            XCTAssertEqual(area.nearest(area.position(corner)), corner)
        }
        XCTAssertEqual(area.clamp(.init(x: -40, y: 999)), .init(x: 12, y: 388))
        XCTAssertEqual(area.position(.topRight), .init(x: 258, y: 12))
        XCTAssertEqual(area.nearest(.init(x: 135, y: 200)), .bottomRight)
    }

    func testKeyboardAndMinimizeStayWithinFreeSpace() {
        for height in [100, 380] {
            let area = SelfViewArea(viewport: .init(width: 320, height: CGFloat(height)), minimized: height == 380)
            XCTAssertEqual(area.size.width, 56)
            XCTAssertEqual(area.position(.bottomLeft).y + area.size.height, CGFloat(height) - 12)
        }
    }
}

final class CallHistoryTests: XCTestCase {
    @MainActor
    func testStreamToTranscriptHonorsReplayAndKeys() async throws {
        let store = TranscriptStore(chatID: UUID().uuidString)
        let api = ParleyAPI(base: URL(string: "https://example.invalid")!)
        var parser = SSEParser()
        let data = #"data: {"type":"live_rows","rows":[{"role":"user","content":"spoken","parley_id":"l","created_at":101}]}"#
        let event = try XCTUnwrap(parser.consume(data))
        store.receive(event, api: api)
        store.receive(event, api: api)
        store.receive(try XCTUnwrap(parser.consume(#"data: {"type":"live_rows","_replay":true,"rows":[{"role":"assistant","content":"old","parley_id":"old","created_at":1}]}"#)), api: api)
        store.receive(try XCTUnwrap(parser.consume(#"data: {"type":"capture_changed","kind":"artifact","artifact_id":"art","artifact_cause":"created","capture":{"kind":"live-call","id":"cap","started_at":100000,"status":"recording"}}"#)), api: api)
        for _ in 0..<100 where store.items.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(store.items.count, 2)
        XCTAssertEqual(store.itemID(forKey: "art"), store.items.first?.id)
        XCTAssertEqual(store.itemID(forKey: "l"), store.items.last?.id)
        XCTAssertFalse(store.turnRunning)
    }

    func testEnvelopePlacementDuplicatesAndInvalidRows() throws {
        let envelope = try decode(Envelope.self, """
        {"type":"live_rows","chat_id":"c","rows":[
            {"parley_id":"l2","created_at":1797000004,"role":"assistant","content":"After"},
            {"parley_id":"l1","created_at":1797000002,"role":"user","content":"Between"},
            {"parley_id":"bad","created_at":1797000001,"role":"tool","content":"Hidden"},null,{}
        ]}
        """)
        var rows = [
            MessageRow(id: 1, role: "user", content: "Start", timestamp: 1797000000000),
            MessageRow(id: 2, role: "assistant", content: "Answer", timestamp: 1797000003)
        ]
        TranscriptMerge.insertSpoken(envelope.spoken, into: &rows)
        TranscriptMerge.insertSpoken(envelope.spoken, into: &rows)
        XCTAssertEqual(rows.map(\.content), ["Start", "Between", "Answer", "After"])
        let items = TranscriptItem.fold(rows)
        guard case .spoken(let m, "user") = items[1], case .spoken(_, "assistant") = items[3] else { return XCTFail() }
        XCTAssertEqual(m.key, "l1")
    }

    func testSameMillisecondLinesSurviveHistoryAndSSEMerge() throws {
        let page = try decode([MessageRow].self, """
        [{"id":100,"role":"user","content":"yes","parley_id":"a","origin":"live"},
         {"id":100,"role":"assistant","content":"yes","parley_id":"b","kind":"live"},
         {"id":100,"role":"assistant","content":"yes","parley_id":"c"}]
        """)
        let envelope = try decode(Envelope.self, #"{"type":"live_rows","rows":[{"role":"user","content":"yes","parley_id":"a","created_at":1}]}"#)
        let rows = TranscriptMerge.merged(existing: envelope.spoken, newest: page).rows
        XCTAssertEqual(rows.count, 3)
        XCTAssertEqual(Set(TranscriptItem.fold(rows).map(\.id)).count, 3)
        XCTAssertEqual(rows[0].displayID, envelope.spoken.first?.displayID)
        XCTAssertEqual(TranscriptMerge.prepended(older: page, to: rows).count, 3)
    }

    func testSpeechIsNeverATwinTurnOrReadReceipt() throws {
        let rows = try decode([MessageRow].self, """
        [{"id":1,"role":"user","content":"same","parley_id":"msg"},
         {"id":1797000000000,"role":"user","content":"same","parley_id":"line","kind":"live"},
         {"id":1797000000001,"role":"assistant","content":"ack","origin":"live"}]
        """)
        XCTAssertEqual(TranscriptMerge.dropTwins(rows).count, 3)
        XCTAssertEqual(TurnMath.userTurns(from: "msg", in: rows), 1)
        guard case .user(let m) = TranscriptItem.fold(rows).first else { return XCTFail() }
        XCTAssertEqual(m.delivery, .delivered)
    }

    func testCallCardFromHistoryAndCache() throws {
        let row = try decode(MessageRow.self, """
        {"id":50,"role":"notification","kind":"artifact","timestamp":50,"parley_id":"art","artifact":{
         "doc_id":"d","source":"capture","capture_id":"cap","capture_kind":"live-call","duration_ms":95000,"video":true}}
        """)
        let cached = try JSONDecoder().decode(MessageRow.self, from: JSONEncoder().encode(row))
        guard case .artifact(_, let key, let card, _) = TranscriptItem.fold([cached]).first else { return XCTFail() }
        XCTAssertEqual(card.callSubtitle, "Live call · 1:35 · with video")
        let doc = card.shelfDoc(chat: "c", date: nil, card: key)
        XCTAssertTrue(doc.isCall)
        XCTAssertEqual(doc.captureId, "cap")
        XCTAssertEqual(doc.durationMS, 95000)
        XCTAssertEqual(doc.artifactId, "art")
    }

    func testCaptureCreatedUpdatedAndRemoved() throws {
        let event = try decode(Envelope.self, """
        {"type":"capture_changed","kind":"artifact","artifact_id":"art","capture":{
         "id":"cap","kind":"live-call","status":"recording","title":"Test","started_at":100000}}
        """)
        var rows = [MessageRow(id: 3, role: "user", content: "hi", timestamp: 101)]
        var capture = try XCTUnwrap(event.capture)
        TranscriptMerge.updateCallCard(key: "art", capture: capture, cause: "created", rows: &rows)
        XCTAssertEqual(rows.first?.artifact?.callSubtitle, "Live call · recording…")
        capture["status"] = .string("complete")
        capture["duration_ms"] = .number(3725000)
        TranscriptMerge.updateCallCard(key: "art", capture: capture, cause: "updated", rows: &rows)
        XCTAssertEqual(rows.first?.artifact?.callSubtitle, "Live call · 1:02:05 · audio only")
        capture["frame_count"] = .number(1)
        TranscriptMerge.updateCallCard(key: "art", capture: capture, cause: "updated", rows: &rows)
        XCTAssertEqual(rows.first?.artifact?.callSubtitle, "Live call · 1:02:05 · with video")
        XCTAssertEqual(rows.count, 2)
        TranscriptMerge.updateCallCard(key: "art", capture: capture, cause: "removed", rows: &rows)
        XCTAssertEqual(rows.map(\.id), [3])
    }

    func testFrameTimelineFollowsStitchedAudio() throws {
        let frames = try decode(FrameTimeline.self, #"{"frames":[{"t_ms":3020},{"t_ms":820},{"t_ms":2090},{"t_ms":1.5},{}]}"#)
        XCTAssertEqual(frames.times, [820, 2090, 3020])
        XCTAssertEqual(frames.index(at: 0), 0)
        XCTAssertEqual(frames.index(at: 2.089), 0)
        XCTAssertEqual(frames.index(at: 2.09), 1)
        XCTAssertEqual(frames.index(at: 99), 2)
        XCTAssertNil(try decode(FrameTimeline.self, #"{"frames":[]}"#).index(at: 5))
        let api = ParleyAPI(base: URL(string: "https://example.test/base")!)
        XCTAssertEqual(api.frameURL("a/b", milliseconds: 820).absoluteString, "https://example.test/base/api/parley/captures/a%2Fb/frames/820.jpg")
    }
}
