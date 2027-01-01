import XCTest
@testable import ParleyCore

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(type, from: Data(json.utf8))
}

final class CallStyleTests: XCTestCase {
    func testActivePrivacyAlwaysHasAnExit() {
        for advanced in [true, false] {
            for realtime in [true, false] {
                let active = CallMenuVisibility(advanced: advanced, realtime: realtime, selection: .turnBased, offRecord: true)
                XCTAssertTrue(active.caret)
                XCTAssertTrue(active.privacy)
                let idle = CallMenuVisibility(advanced: advanced, realtime: realtime, selection: .turnBased, offRecord: false)
                XCTAssertEqual(idle.privacy, advanced && realtime)
                XCTAssertEqual(idle.caret, advanced)
            }
        }
    }

    func testDuplexOnlyNeedsNoTranscriber() throws {
        let caps = try decode(CallCapabilities.self, #"{"live":{"configured":true},"stt":null,"tts":null}"#)
        let styles = CallCapabilities.styles(caps)
        XCTAssertEqual(styles, [.realtime])
        XCTAssertEqual(CallStyle.turnBased.resolved(in: styles), .realtime)
        XCTAssertEqual(CallStyle.realtime.resolved(in: [.turnBased]), .turnBased)
    }

    func testSpeechCapabilitiesAndOrder() throws {
        let both = try decode(CallCapabilities.self, #"{"live":{"configured":true},"stt":{"capabilities":["live","batch"]}}"#)
        XCTAssertEqual(CallCapabilities.styles(both), CallStyle.allCases)
        XCTAssertTrue(CallCapabilities.streams(both, preferred: true))
        XCTAssertFalse(CallCapabilities.streams(both, preferred: false))
        let batch = try decode(CallCapabilities.self, #"{"stt":{"capabilities":["batch"]}}"#)
        XCTAssertEqual(CallCapabilities.styles(batch), [.turnBased])
        XCTAssertFalse(CallCapabilities.streams(batch, preferred: true))
        let stream = try decode(CallCapabilities.self, #"{"stt":{"capabilities":["live"]}}"#)
        XCTAssertEqual(CallCapabilities.styles(stream), [.turnBased])
        XCTAssertTrue(CallCapabilities.streams(stream, preferred: false))
        XCTAssertEqual(CallCapabilities.styles(try decode(CallCapabilities.self, "{}")), [])
        XCTAssertEqual(CallCapabilities.styles(nil), [.turnBased])
    }

    func testDamagedSpeechSlotsDoNotHideRealtime() throws {
        let caps = try decode(CallCapabilities.self, """
        {"live":{"configured":true},"stt":{},"tts":{"provider":"p","voices":[null,2,{"id":0},"one",{"id":"two"}]}}
        """)
        XCTAssertEqual(CallCapabilities.styles(caps), [.realtime])
        for id in ["one", "two"] {
            XCTAssertEqual(caps.voice(defaultVoice: "", choices: ["p": id]), id)
        }
        let malformed = try decode(CallCapabilities.self, #"{"live":{"configured":true},"stt":"bad","tts":false}"#)
        XCTAssertEqual(CallCapabilities.styles(malformed), [.realtime])
    }

    func testStoredStylesMigrateOnlyOnce() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertNil(CallPreferences(defaults: defaults).style)
        for old in ["streaming", "turn-based", "duplex"] {
            defaults.removePersistentDomain(forName: suite)
            defaults.set(old, forKey: "parley.callStyle")
            var settings = CallPreferences(defaults: defaults)
            XCTAssertEqual(settings.style, old == "duplex" ? .realtime : .turnBased)
            XCTAssertEqual(settings.transcription, old == "duplex" ? nil : old == "streaming")
            XCTAssertEqual(defaults.string(forKey: "parley.callStyle"), settings.style?.rawValue)
            settings.transcription = old != "streaming"
            settings.save(defaults: defaults)
            XCTAssertEqual(CallPreferences(defaults: defaults).transcription, settings.transcription)
        }
    }

    func testDisconnectGraceDoesNotSlideAndKeepaliveRetriesOnce() {
        let now = Date()
        var link = CallConnectivity()
        link.disconnected(now: now)
        link.disconnected(now: now + 10)
        XCTAssertEqual(link.deadline, now + 12)
        link.connected()
        XCTAssertNil(link.deadline)
        XCTAssertEqual(link.keepalive(status: 0), .retry)
        XCTAssertEqual(link.keepalive(status: 200), .ok)
        XCTAssertEqual(link.keepalive(status: 0), .retry)
        XCTAssertEqual(link.keepalive(status: 0), .lost)
        XCTAssertEqual(CallConnectivity.Probe.lost, link.keepalive(status: 404))
    }

    func testBargeSensitivityAndRelease() {
        var gate = BargeGate()
        let now = Date()
        gate.speech(true, now: now)
        XCTAssertFalse(gate.shouldInterrupt(now: now + 1, sensitivity: 0))
        XCTAssertTrue(gate.shouldInterrupt(now: now + 0.2, sensitivity: 75))
        XCTAssertFalse(gate.shouldInterrupt(now: now + 0.2, sensitivity: 25))
        gate.speech(false, now: now + 0.3)
        XCTAssertFalse(gate.shouldInterrupt(now: now + 1, sensitivity: 100))
    }

    func testJSONHeadersEvenWithoutBody() throws {
        let api = ParleyAPI(base: URL(string: "https://example.invalid")!)
        for method in ["POST", "PUT", "PATCH", "DELETE"] {
            let request = try api.jsonRequest(method, "test")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
            XCTAssertNil(request.httpBody)
        }
        XCTAssertNil(try api.jsonRequest("GET", "test").value(forHTTPHeaderField: "Content-Type"))
    }

    func testOfferRouting() throws {
        let live = try XCTUnwrap(CallTransport.duplex.offer(sdp: "s", chatID: "parley:x", serverVoice: false, voice: "v", keyterms: []))
        XCTAssertEqual(live["echoCancelled"] as? Bool, true)
        // The bridge renders the call's cues into the call audio; the app plays none itself.
        XCTAssertEqual(live["callCues"] as? String, "stream")
        XCTAssertNoThrow(try VoiceProtocol.offer(sdp: "s", chat: "parley:x", keyterms: [], save: .text).encode(transport: .signaling))
        XCTAssertTrue(JSONSerialization.isValidJSONObject(live))
        XCTAssertEqual(live["mode"] as? String, "live")
        XCTAssertEqual(live["chat_id"] as? String, "parley:x")
        XCTAssertEqual(live["sdp"] as? String, "s")
        XCTAssertEqual(live["type"] as? String, "offer")
        XCTAssertNil(live["voice"])
        XCTAssertNil(CallTransport.batch.mode(serverVoice: true))
        XCTAssertEqual(CallTransport.streaming.mode(serverVoice: true), "talk")
        XCTAssertEqual(CallTransport.streaming.mode(serverVoice: false), "stream")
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
    private var state = LiveCallState(save: .full)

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
        XCTAssertEqual(receive(#"{"type":"live-state","state":"failed","detail":"busy with other calls"}"#), "Agent unavailable: busy with other calls")
        XCTAssertTrue(LiveCallState.offerError(503, detail: nil).contains("busy"))
        XCTAssertTrue(LiveCallState.offerError(0, detail: nil).contains("reached"))
        XCTAssertTrue(LiveCallState.offerError(501, detail: nil).contains("configured"))
    }

    func testIdleWarningClearKeepaliveAndTerminalReasons() throws {
        let now = Date()
        _ = state.receive(Data(#"{"type":"live-idle-warning","seconds_left":27}"#.utf8), now: now)
        XCTAssertEqual(state.idleDeadline, now + 27)
        receive(#"{"type":"live-idle-cleared"}"#)
        XCTAssertNil(state.idleDeadline)
        _ = state.receive(Data(#"{"type":"live-idle-warning"}"#.utf8), now: now)
        XCTAssertEqual(state.idleDeadline, now + 60)
        XCTAssertEqual(try JSONSerialization.jsonObject(with: LiveCallState.keepalive) as? [String: String], ["type": "live-keepalive"])
        state.clearIdleWarning()
        XCTAssertNil(state.idleDeadline)
        XCTAssertTrue(try XCTUnwrap(receive(#"{"type":"live-state","state":"ended","detail":"idle"}"#)).contains("nobody spoke"))
        XCTAssertTrue(try XCTUnwrap(receive(#"{"type":"live-state","state":"ended","detail":"max_seconds"}"#)).contains("time limit"))
    }

    func testLatestNoteExpiresAndLateRecordingRecovers() {
        let now = Date()
        _ = state.receive(Data(#"{"type":"listening"}"#.utf8), now: now)
        state.showNote("Camera interrupted", now: now)
        _ = state.receive(Data(#"{"type":"live-delegation","state":"failed"}"#.utf8), now: now + 5)
        state.tick(now + 9)
        XCTAssertEqual(state.note, "The agent did not answer.")
        state.tick(now + 16)
        XCTAssertNil(state.note)
        XCTAssertEqual(state.recording, .unknown)
        receive(#"{"type":"live-recording","capture_id":"cap"}"#)
        XCTAssertEqual(state.recording, .on)
        receive(#"{"type":"live-recording"}"#)
        XCTAssertEqual(state.recording, .off)
        XCTAssertNil(state.captureID)
    }

    // docs/LIVE_VOICE.md §Call cues; the same rule as src/audio/realtime/handoverCues.ts.
    func testHandoverCuesOncePerHandover() {
        func step(_ name: String) -> CallCue? {
            receive(#"{"type":"live-delegation","state":"\#(name)"}"#)
            return state.takeCue()
        }
        receive(#"{"type":"listening"}"#)
        XCTAssertNil(step("answering"), "no answer cue without a hand-over asked")
        XCTAssertEqual(step("started"), .handover)
        XCTAssertTrue(state.asking)
        XCTAssertNil(step("finished"))
        XCTAssertFalse(state.asking)
        XCTAssertEqual(step("answering"), .answer)
        XCTAssertNil(step("answering"), "one answer cue per hand-over")
        XCTAssertNil(state.takeCue(), "taken once")
        // A second hand-over out while the first answer arrives: the working state stays on.
        XCTAssertEqual(step("started"), .handover)
        XCTAssertEqual(step("started"), .handover)
        XCTAssertEqual(step("answering"), .answer)
        XCTAssertTrue(state.asking)
        XCTAssertNil(step("failed"))
        XCTAssertEqual(step("answering"), .answer)
        XCTAssertNil(step("answering"))
        XCTAssertNil(step("someday"), "an unknown state is ignored")
    }

    func testSpokenYouSurvivesLiveTranscript() {
        receive(#"{"type":"live-transcript","item_id":"u","role":"user","text":"You","is_final":true}"#)
        XCTAssertEqual(state.lines.first?.visible, "You")
    }

    func testPartialReplacesAndLateFinalDoesNotClearNewerLine() {
        receive(#"{"type":"live-transcript","item_id":"u","role":"user","text":"Hi","is_final":false}"#)
        receive(#"{"type":"live-transcript","item_id":"u","role":"user","text":"Hi again","is_final":false}"#)
        XCTAssertEqual(state.lines.first?.visible, "Hi again")
        XCTAssertTrue(state.lines[0].provisional)
        state.audible = true
        receive(#"{"type":"live-transcript","item_id":"a","role":"assistant","text":"Hello","is_final":false}"#)
        receive(#"{"type":"live-transcript","item_id":"u","role":"user","text":"Hi again","is_final":true}"#)
        XCTAssertFalse(state.lines[0].provisional)
        XCTAssertEqual(state.lines[1].visible, "Hello")
        receive(#"{"type":"live-transcript","item_id":"a","role":"assistant","text":"Hello","is_final":true,"interrupted":true}"#)
        XCTAssertTrue(state.lines[1].interrupted)
    }

    func testSpokenRowTakesOverProvisionalInPlace() {
        receive(#"{"type":"live-transcript","item_id":"u","role":"user","text":"Hello","is_final":false}"#)
        var items: [TranscriptItem] = []
        state.overlay(&items)
        let id = items.first?.id
        var stored = MessageRow(id: 1, role: "user", content: "Hello!", parleyID: "live_saved")
        stored.kind = "live"
        stored.itemID = "u"
        state.confirm([stored])
        items = TranscriptItem.fold([stored])
        state.overlay(&items)
        guard items.count == 1, case .spoken(let message, _) = items.first else { return XCTFail() }
        XCTAssertEqual(message.id, id)
        XCTAssertEqual(message.text, "Hello!")
        XCTAssertFalse(message.pending)
    }

    func testUnheardCutOffAndLocalLinesAtHangup() {
        receive(#"{"type":"live-transcript","item_id":"a","role":"assistant","text":"queued","is_final":false}"#)
        state.interrupt()
        receive(#"{"type":"live-transcript","item_id":"u","role":"user","text":"Earlier","is_final":true}"#)
        let later = TranscriptItem.user(Message(id: 1, key: nil, text: "Later", date: Date() + 60))
        var items = [later]
        state.overlay(&items)
        guard items.count == 2, case .spoken(let line, _) = items.first else { return XCTFail() }
        XCTAssertEqual(line.text, "Earlier")
        state.endSpeech()
        XCTAssertTrue(state.lines.isEmpty)
    }

    func testAudioPacingAndCutOff() {
        let now = Date()
        let event = Data(#"{"type":"live-transcript","role":"assistant","item_id":"a","text":"one two three","is_final":true}"#.utf8)
        _ = state.receive(event, now: now)
        XCTAssertEqual(state.lines[0].visible, "")
        state.audible = true
        state.tick(now + 1)
        XCTAssertEqual(state.lines[0].visible, "one")
        state.tick(now + 1.4)
        XCTAssertEqual(state.lines[0].visible, "one two")
        receive(#"{"type":"live-interrupted"}"#)
        state.tick(now + 5)
        XCTAssertEqual(state.lines[0].visible, "one two")
        XCTAssertFalse(state.lines[0].provisional)
        XCTAssertTrue(state.lines[0].interrupted)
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
        XCTAssertTrue(state.lines.isEmpty)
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

    func testCameraPauseAndRecovery() {
        var generation = CameraGeneration()
        let token = generation.begin()
        func action(_ event: CameraPause.Event, _ paused: CameraPause? = nil,
                    wanted: Bool = true, live: Bool = true) -> CameraPause.Action {
            CameraPause.action(event, paused: paused, wanted: wanted, live: live, current: generation.accepts(token))
        }
        XCTAssertEqual(action(.inactive), .none)
        XCTAssertEqual(action(.active), .none)
        XCTAssertEqual(action(.interrupted), .pause)
        XCTAssertEqual(action(.interruptionEnded, .interruption), .resume)
        XCTAssertEqual(action(.active, .interruption), .resume)
        XCTAssertEqual(action(.background, .interruption), .suspend)
        XCTAssertEqual(action(.interruptionEnded, .background), .none)
        XCTAssertEqual(action(.active, .background), .resume)
        XCTAssertEqual(action(.active, .background, wanted: false), .none)
        XCTAssertEqual(action(.active, .background, live: false), .none)
        generation.stop()
        XCTAssertEqual(action(.interruptionEnded, .interruption), .none)
        XCTAssertEqual(action(.interrupted), .none)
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
        XCTAssertEqual(card.captureID, "cap")
        XCTAssertTrue(card.isCall)
        XCTAssertEqual(card.durationMS, 95000)
        XCTAssertEqual(key, "art")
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

    func testLateLineCrossesUndatedRowsAndUpdatedCardWinsTie() throws {
        let event = try decode(Envelope.self, #"{"type":"live_rows","rows":[{"role":"user","parley_id":"u","content":"hi","created_at":100}]}"#)
        var rows = [MessageRow(id: 1, role: "user", content: "later", timestamp: 105),
                    MessageRow(id: 2, role: "tool", content: "undated")]
        TranscriptMerge.insertSpoken(event.spoken, into: &rows)
        XCTAssertEqual(rows.map(\.content), ["hi", "later", "undated"])
        let capture: [String: JSONValue] = ["id": .string("cap"), "started_at": .number(100000.1)]
        TranscriptMerge.updateCallCard(key: "art", capture: capture, cause: "updated", rows: &rows)
        XCTAssertEqual(rows.first?.artifact?.captureID, "cap")
        let page = TranscriptMerge.unique([rows[1], rows[0], rows[0]])
        XCTAssertEqual(page.compactMap(\.parleyID), ["art", "u"])
    }

    @MainActor
    func testInFlightAgentTurnStaysAheadOfLaterSpeech() async throws {
        let store = TranscriptStore(chatID: UUID().uuidString)
        let api = ParleyAPI(base: URL(string: "https://example.invalid")!)
        for json in [
            #"{"type":"turn_start","timestamp":102}"#,
            #"{"type":"reply_delta","text":"checking"}"#,
            #"{"type":"tool_call","tool_name":"calendar"}"#,
            #"{"type":"live_rows","rows":[{"role":"user","parley_id":"u","content":"later","created_at":105},{"role":"assistant","parley_id":"v","content":"earlier","created_at":101}]}"#
        ] {
            store.receive(.envelope(try decode(Envelope.self, json)), api: api)
        }
        for _ in 0..<100 where store.items.count < 5 { try await Task.sleep(for: .milliseconds(10)) }
        guard store.items.count == 5, case .spoken(let first, _) = store.items[0],
              case .assistant = store.items[1], case .tools = store.items[2],
              case .working = store.items[3], case .spoken(let last, _) = store.items[4] else { return XCTFail() }
        XCTAssertEqual(first.text, "earlier")
        XCTAssertEqual(last.text, "later")
    }

    @MainActor
    func testCallsExcludedFromShelfCacheAndSearch() async throws {
        var shelf = try decode(Shelf.self, """
        {"order":["call","meeting","old"],"docs":{"call":{"id":"call","captureKind":"live-call"},
        "meeting":{"id":"meeting","source":"capture","captureId":"meeting"},"old":{"id":"old","captureId":"cap"}},
        "closed":[{"id":"closed","capture_kind":"live-call"}]}
        """)
        shelf.excludeCalls(["cap"])
        XCTAssertEqual(shelf.open.map(\.id), ["meeting"])
        XCTAssertTrue(shelf.closed.isEmpty)
        let store = DocShelfStore(device: "test")
        let shown = try decode(Envelope.self, #"{"type":"doc_show","content":"speech","capture_kind":"live-call","capture_id":"cap"}"#)
        store.receive(.envelope(shown), api: ParleyAPI(base: URL(string: "https://example.invalid")!))
        XCTAssertNil(store.fresh)
        XCTAssertTrue(store.contents.isEmpty)
        let results = SearchResults.parse(Data(#"{"hits":[{"session_id":"a","capture_kind":"live-call"},{"session_id":"a","origin":"live"},{"session_id":"b","role":"user"}]}"#.utf8))
        XCTAssertEqual(results.messages.map(\.chatID), ["b"])
    }

    func testLiveAskFoldsIntoOneNoteWithCallContext() throws {
        let json = #"{"id":7,"role":"user","origin":"live_ask","content":"[Live call, the last things said (most recent last)]\nVoice: hear you.\nUser: Hey I'm gonna do a quick audio test\n\n[Request from the live call]\nWhat is on my calendar tomorrow?"}"#
        let items = TranscriptItem.fold([try decode(MessageRow.self, json)])
        XCTAssertEqual(items.count, 1)
        guard case .liveAsk(7, let ask) = items.first else { return XCTFail("Expected a live call note") }
        XCTAssertEqual(ask.request, "What is on my calendar tomorrow?")
        XCTAssertEqual(ask.context, ["Voice: hear you.", "User: Hey I'm gonna do a quick audio test"])
    }

    func testLiveAskWithVoicePrefixOrNoDigest() {
        let tagged = LiveAsk("[voice] [Live call, the last things said]\nUser: x\n\n[Request from the live call]\nbook it")
        XCTAssertEqual(tagged.request, "book it")
        XCTAssertEqual(tagged.context, ["User: x"])
        let plain = LiveAsk("book it")
        XCTAssertEqual(plain.request, "book it")
        XCTAssertTrue(plain.context.isEmpty)
        XCTAssertEqual(plain.summary(), "Asked the agent: book it")
    }

    private func callRow(_ id: Int, _ role: String, _ text: String, origin: String = "live") -> MessageRow {
        var row = MessageRow(id: id, role: role, content: text)
        row.origin = origin
        return row
    }

    func testSpokenYouSurvivesHistory() {
        let items = TranscriptItem.fold([callRow(1, "user", "You")])
        guard case .spoken(let message, "user") = items.first else { return XCTFail() }
        XCTAssertEqual(message.text, "You")
    }

    func testScopedVerdictOnLateLine() {
        var check = callRow(1, "user", "opaque", origin: "live_ask")
        var meta = LiveMetadata(version: 1, live_call: "peer", generation: 2, kind: "check")
        meta.call_id = "task"
        meta.reply_id = "r"
        meta.request = "Question"
        meta.verdict = .init(kind: "confirmed", correction: nil)
        check.liveMetadata = meta
        var stale = callRow(2, "assistant", "Paris")
        stale.liveMetadata = LiveMetadata(version: 1, live_call: "peer", generation: 1, kind: "line", reply_id: "r")
        var target = callRow(3, "assistant", "Paris")
        target.liveMetadata = LiveMetadata(version: 1, live_call: "peer", generation: 2, kind: "line", reply_id: "r")
        let items = TranscriptItem.fold([check, stale, target])
        guard case .spoken(let a, _) = items[0], case .spoken(let b, _) = items[1],
              case .liveAsk(_, let ask) = items[2] else { return XCTFail() }
        XCTAssertNil(a.verdict)
        XCTAssertEqual(b.verdict, .confirmed)
        XCTAssertEqual(ask.request, "Question")
    }

    private var cameraCheck: MessageRow {
        callRow(4, "user", """
        [Live call, the last things said (most recent last)]
        User: Can you see me?
        Voice: Yes, I can see you.

        [Request from the live call]
        Can you see me?

        The voice model has already answered the person: "Yes, I can see you."

        Write two lines in the content field. Give a correction starting with "Actually," or "Not quite,".
        [Image attached at: /path/a.jpg]
        [screenshot]
        [Image attached at: /path/b.jpg]
        [screenshot]
        """, origin: "live_ask")
    }

    func testVisionStepsBelongToCameraCheck() {
        let items = TranscriptItem.fold([
            cameraCheck,
            MessageRow(id: 5, role: "assistant", content: ""),
            MessageRow(id: 6, role: "tool", content: "first", toolName: "vision_analyze"),
            MessageRow(id: 7, role: "assistant", content: ""),
            MessageRow(id: 8, role: "tool", content: "second", toolName: "vision_analyze"),
            MessageRow(id: 9, role: "assistant", content: "Visible.\nConfirmed"),
            callRow(10, "assistant", "  "),
            callRow(11, "user", "Next"),
        ])
        guard items.count == 2, case .liveAsk(_, let ask) = items.first else { return XCTFail() }
        XCTAssertEqual(ask.tools.compactMap { $0.result }, ["first", "second"])
        XCTAssertEqual(ask.reply, "Visible.")
    }

    func testCameraCheckMarksMatchingSpeechBeforeInterleavedLines() {
        let items = TranscriptItem.fold([
            callRow(1, "user", "Can you see me?"),
            callRow(2, "assistant", "“Yes,  I can\nsee you.”"),
            callRow(3, "assistant", "Still there?"),
            cameraCheck,
            callRow(5, "assistant", "One moment."),
            MessageRow(id: 6, role: "assistant", content: "Yes, you're visible.\n confirmed!  \n"),
        ])
        guard items.count == 5, case .spoken(let voice, "assistant") = items[1],
              case .liveAsk(4, let ask) = items[2], case .spoken(let other, _) = items[3],
              case .spoken(let later, _) = items[4] else { return XCTFail() }
        XCTAssertEqual(ask.request, "Can you see me?")
        XCTAssertEqual(ask.summary(), "Agent checked: Can you see me?")
        XCTAssertEqual(ask.context, ["User: Can you see me?", "Voice: Yes, I can see you."])
        XCTAssertEqual(ask.pictures, 2)
        XCTAssertEqual(ask.reply, "Yes, you're visible.")
        XCTAssertEqual(ask.verdict, .confirmed)
        XCTAssertEqual(voice.verdict, .confirmed)
        XCTAssertNil(other.verdict)
        XCTAssertNil(later.verdict)
    }

    func testCorrectionFallsBackToNearestEarlierVoice() {
        for correction in ["Actually, I only see tiles.", "Not quite, I see tiles."] {
            let items = TranscriptItem.fold([
                callRow(1, "assistant", "Hello"), callRow(2, "assistant", "Yes, I can…"),
                callRow(3, "user", "Really?"), cameraCheck,
                MessageRow(id: 5, role: "assistant", content: "No.\n\(correction)"),
            ])
            guard items.count == 4, case .spoken(let first, _) = items[0],
                  case .spoken(let voice, _) = items[1], case .liveAsk(_, let ask) = items[2] else { return XCTFail() }
            XCTAssertNil(first.verdict)
            XCTAssertEqual(voice.verdict, .corrected(correction))
            XCTAssertEqual(ask.verdict, voice.verdict)
            XCTAssertEqual(ask.reply, "No.")
        }
    }

    func testUnspokenDelegationSaysSoOnItsRow() throws {
        for (spoken, suffix) in [("no", " · not spoken"), ("cut", " · cut off"), ("yes", "")] {
            let meta = try JSONDecoder().decode(LiveMetadata.self, from: Data(
                #"{"version":1,"live_call":"p","generation":1,"kind":"delegate","call_id":"c","request":"Tomorrow?","spoken":"\#(spoken)"}"#.utf8))
            XCTAssertEqual(LiveAsk("", metadata: meta).summary(), "Asked the agent: Tomorrow?" + suffix)
        }
    }

    func testReadingMarksOnTheHandoverRow() throws {
        func ask(_ extra: String) throws -> LiveAsk {
            let meta = try JSONDecoder().decode(LiveMetadata.self, from: Data(
                (#"{"version":1,"live_call":"p","generation":1,"kind":"delegate","call_id":"c","request":"Tomorrow?","answer":"Nine. Bring the card.""# + extra + "}").utf8))
            return LiveAsk("", metadata: meta)
        }
        // Truncated alone: the first part was spoken; the Spoken section holds what was read.
        let first = try ask(#","spoken":"yes","truncated":true,"spoken_part":"Nine. The rest is in the chat.","answered_ms":3000"#)
        XCTAssertEqual(first.summary(), "Asked the agent: Tomorrow? · spoke the first part")
        XCTAssertEqual(first.sections, LiveAsk.Sections(request: "Tomorrow?", context: [], camera: "None",
            outcome: "Answered in 3.0 s · spoke the first part", spoken: "Nine. The rest is in the chat."))

        // Stopped early: the reason in words, a server reason raw.
        for (reason, said) in [("interrupted", "you spoke over it"), ("new_utterance", "you said something new"),
                               ("muted", "muted"), ("quiet", "agent set to quiet"), ("server_gone", "server_gone")] {
            let stopped = try ask(#","spoken":"cut","truncated":true,"read_stopped":"\#(reason)","spoken_part":"Nine.""#)
            XCTAssertEqual(stopped.summary(), "Asked the agent: Tomorrow? · reading stopped")
            XCTAssertEqual(stopped.sections, LiveAsk.Sections(request: "Tomorrow?", context: [], camera: "None",
                outcome: "Answered · reading stopped", spoken: "Nine.", notes: ["Reading stopped: " + said]))
        }

        // Nothing spoken stays "not spoken"; cancelled wins over every reading mark.
        XCTAssertEqual(try ask(#","spoken":"no","truncated":true"#).summary(), "Asked the agent: Tomorrow? · not spoken")
        let cancelled = try ask(#","cancelled":true,"read_stopped":"interrupted","steered":["make it Friday","make it Monday"]"#)
        XCTAssertEqual(cancelled.summary(), "Asked the agent: Tomorrow? · cancelled")
        XCTAssertEqual(cancelled.sections.outcome, "Answered · cancelled")
        XCTAssertEqual(cancelled.sections.notes, ["Reading stopped: you spoke over it", "Changed to: make it Monday"])

        // A restart says what it replaces.
        let restart = try ask(#","spoken":"yes","restart_of":"u0""#)
        XCTAssertEqual(restart.summary(), "Asked the agent: Tomorrow?")
        XCTAssertEqual(restart.sections.notes, ["Replaces a cancelled request"])

        // Missing fields: exactly as before.
        let plain = try ask(#","spoken":"cut""#)
        XCTAssertEqual(plain.summary(), "Asked the agent: Tomorrow? · cut off")
        XCTAssertEqual(plain.sections, LiveAsk.Sections(request: "Tomorrow?", context: [], camera: "None", outcome: "Answered · cut off"))
    }

    func testHandoverSectionsDecodeNewAndOldRows() throws {
        // New shape: the request as sent, the call lines, three stored frames, the answer time.
        let new = #"{"id":9,"role":"user","origin":"live_ask","content":"opaque","attachments":[{"url":"/api/parley/uploads/u/1","mimeType":"image/jpeg"},{"url":"/api/parley/uploads/u/2","mimeType":"image/jpeg"},{"url":"/api/parley/uploads/u/3","mimeType":"image/jpeg"}],"live_ask":{"version":1,"live_call":"p","generation":1,"kind":"delegate","call_id":"c","user_message_id":"u","request":"Read the letter","sent_request":"[Atlas refers to you, the agent.]\nRead the letter","context":["User: the letter?","Voice: Let me look."],"pictures":3,"answer":"Tuesday.","spoken":"cut","answered_ms":6400,"some_future_field":{"x":1}}}"#
        guard case .liveAsk(_, let ask) = TranscriptItem.fold([try decode(MessageRow.self, new)]).first else { return XCTFail() }
        XCTAssertEqual(ask.metadata?.sent_request, "[Atlas refers to you, the agent.]\nRead the letter")
        XCTAssertEqual(ask.frames.count, 3)
        XCTAssertEqual(ask.sections, LiveAsk.Sections(
            request: "[Atlas refers to you, the agent.]\nRead the letter",
            context: ["User: the letter?", "Voice: Let me look."],
            camera: "3 frames", outcome: "Answered in 6.4 s · cut off"))
        XCTAssertEqual(ask.summary(), "Asked the agent: Read the letter · cut off")

        // Old shape: no sent_request / answered_ms; a trailing blank context line.
        let old = #"{"id":10,"role":"user","origin":"live_ask","content":"opaque","live_ask":{"version":1,"live_call":"p","generation":1,"kind":"delegate","call_id":"d","request":"Tomorrow?","context":["User: hi",""],"answer":"Free."}}"#
        guard case .liveAsk(_, let older) = TranscriptItem.fold([try decode(MessageRow.self, old)]).first else { return XCTFail() }
        XCTAssertNotNil(older.metadata)
        XCTAssertEqual(older.sections, LiveAsk.Sections(request: "Tomorrow?", context: ["User: hi"], camera: "None", outcome: "Answered"))

        // No metadata at all: parsed from the text.
        let plain = LiveAsk("[Live call, the last things said (most recent last)]\nUser: hi\n\n[Request from the live call]\nBook it")
        XCTAssertEqual(plain.sections, LiveAsk.Sections(request: "Book it", context: ["User: hi"], camera: "None", outcome: "No answer yet"))
        XCTAssertEqual(LiveAsk.seconds(12_400), "12 s")
        XCTAssertEqual(LiveAsk("x", attachments: 1).sections.camera, "1 frame")
    }

    func testDelegationKeepsAnswerBubble() {
        let items = TranscriptItem.fold([
            callRow(1, "user", "[Request from the live call]\nWhat's on my calendar?", origin: "live_ask"),
            MessageRow(id: 2, role: "assistant", content: "Lunch at noon."),
        ])
        guard items.count == 2, case .liveAsk(_, let ask) = items[0],
              case .assistant(let reply) = items[1] else { return XCTFail() }
        XCTAssertEqual(ask.summary(), "Asked the agent: What's on my calendar?")
        XCTAssertEqual(ask.reply, reply.text)
        XCTAssertEqual(reply.text, "Lunch at noon.")
    }

    func testUnknownCallFormatsPreserveText() {
        let raw = "??? The voice model has already answered the person: \"unfinished"
        let ask = LiveAsk(raw)
        XCTAssertEqual(ask.request, raw)
        XCTAssertNil(ask.voicedAnswer)
        let unknown = "CONFIRMED\nI can't tell."
        let items = TranscriptItem.fold([cameraCheck, MessageRow(id: 5, role: "assistant", content: unknown)])
        guard items.count == 1, case .liveAsk(_, let check) = items.first else { return XCTFail() }
        XCTAssertEqual(check.reply, unknown)
        XCTAssertNil(check.verdict)
    }

    func testPlayerCombinesCaptureMetadataAndLines() throws {
        let metadata = #"{"capture":{"id":"cap","status":"recording","duration_ms":84500}}"#
        let lines = #"""
        {"capture_id":"cap","lines":[
            {"item_id":"a","role":"user","text":"Hello\n\nAnother paragraph.","t_ms":62900},
            {"item_id":"b","role":"assistant","text":"Hi","t_ms":64000,"interrupted":true}
        ]}
        """#
        let recording = try CallRecording(metadata: Data(metadata.utf8), lines: Data(lines.utf8))
        XCTAssertTrue(recording.live)
        XCTAssertEqual(recording.duration, 84.5)
        XCTAssertEqual(recording.lines, [
            .init(seconds: 62, speaker: "You", text: "Hello\n\nAnother paragraph."),
            .init(seconds: 64, speaker: "Agent", text: "Hi (cut off)"),
        ])
    }

    func testPlayerStatusWithNoSpeechOrDuration() throws {
        let lines = Data(#"{"capture_id":"cap","lines":[]}"#.utf8)
        for status in ["pending", "transcribing", "complete"] {
            let metadata = #"{"capture":{"id":"cap","status":"\#(status)"}}"#
            let recording = try CallRecording(metadata: Data(metadata.utf8), lines: lines)
            XCTAssertEqual(recording.live, status != "complete")
            XCTAssertNil(recording.duration)
            XCTAssertTrue(recording.lines.isEmpty)
        }
    }

    func testPartialFrameListAndSliderBounds() throws {
        let frames = try decode(FrameTimeline.self, #"{"frames":[null,7,{},{"t_ms":-10},{"t_ms":200},{"t_ms":900}]}"#)
        XCTAssertEqual(frames.times, [200, 900])
        XCTAssertEqual(frames.sliderIndex(-1), 0)
        XCTAssertEqual(frames.sliderIndex(0.6), 1)
        XCTAssertEqual(frames.sliderIndex(500), 1)
        XCTAssertNil(frames.sliderIndex(.nan))
        XCTAssertNil(try decode(FrameTimeline.self, #"{"frames":null}"#).sliderIndex(1))
    }
}

final class LiveCallSaveTests: XCTestCase {
    func testSyncedChoiceAndOffer() throws {
        XCTAssertEqual(CallPrivacy(prefs: [:]).save, .text)
        let defaultOffer = try XCTUnwrap(CallTransport.duplex.offer(sdp: "s", chatID: "chat", serverVoice: false,
                                                                   voice: "", keyterms: []))
        XCTAssertEqual(defaultOffer["liveCallSave"] as? String, "text")
        for value in LiveCallSave.allCases {
            let save = CallPrivacy(prefs: ["liveCallSave": value.rawValue]).save
            let offer = try XCTUnwrap(CallTransport.duplex.offer(sdp: "s", chatID: "chat", serverVoice: false,
                                                                  voice: "", keyterms: [], save: save))
            XCTAssertEqual(offer["liveCallSave"] as? String, value.rawValue)
        }
        XCTAssertEqual(CallPrivacy(prefs: ["callKeepAudio": true]).save, .full)
        XCTAssertEqual(CallPrivacy(prefs: ["callKeepAudio": true, "callOffRecord": true]).save, .off)
        XCTAssertEqual(CallPrivacy(prefs: ["liveCallSave": "off", "callOffRecord": false]).save, .text)
        XCTAssertEqual(CallPrivacy(prefs: ["liveCallSave": "full", "callKeepAudio": false]).save, .text)
        XCTAssertEqual(LiveCallState(save: .off).recordingLabel, "Off the record")
        XCTAssertEqual(LiveCallState(save: .text).recordingLabel, "Text only")
    }

    func testPrivateTranscriptIsNeverOverlaid() {
        var state = LiveCallState(save: .off)
        _ = state.receive(Data(#"{"type":"live-transcript","item_id":"u1","role":"user","text":"Private words","is_final":true}"#.utf8))
        XCTAssertTrue(state.lines.isEmpty)
    }

    func testTextOnlyCardAndPlayer() throws {
        let card = try JSONDecoder().decode(MessageRow.Artifact.self, from: Data(
            #"{"capture_kind":"live-call","text_only":true,"duration_ms":65000,"video":false}"#.utf8))
        XCTAssertEqual(card.callSubtitle, "Live call · 1:05 · text only")
        let recording = try CallRecording(
            metadata: Data(#"{"capture":{"id":"cap","status":"complete","text_only":true}}"#.utf8),
            lines: Data(#"{"lines":[{"role":"user","text":"Hello","t_ms":1000}]}"#.utf8))
        XCTAssertTrue(recording.textOnly)
        XCTAssertEqual(recording.lines.first?.text, "Hello")
    }
}
