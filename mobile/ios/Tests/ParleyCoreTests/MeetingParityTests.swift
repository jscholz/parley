import XCTest
@testable import ParleyCore

final class MeetingParityTests: XCTestCase {
    func testAgentChoiceReflectsInvitationAndDefaultsToAddressed() {
        XCTAssertEqual(MeetingVoicePolicy.agentChoice(invited: false, speakMode: "free"), "none")
        XCTAssertEqual(MeetingVoicePolicy.agentChoice(invited: true, speakMode: "free"), "free")
        XCTAssertEqual(MeetingVoicePolicy.agentChoice(invited: true, speakMode: "addressed"), "addressed")
        XCTAssertEqual(MeetingVoicePolicy.agentChoice(invited: true, speakMode: ""), "addressed")
    }

    func testExplicitSpeakingChoiceAlwaysWritesEvenIfCachedSelectionMatches() {
        XCTAssertEqual(MeetingVoicePolicy.speakModeToWrite(for: "addressed"), "addressed")
        XCTAssertEqual(MeetingVoicePolicy.speakModeToWrite(for: "free"), "free")
        XCTAssertNil(MeetingVoicePolicy.speakModeToWrite(for: "none"))
    }

    func testInviteUsesFreshServerModeUnlessSupersededByNewChoice() {
        XCTAssertEqual(MeetingVoicePolicy.inviteMode(server: "free", current: "addressed", changed: false), "free")
        XCTAssertEqual(MeetingVoicePolicy.inviteMode(server: "free", current: "addressed", changed: true), "addressed")
        XCTAssertEqual(MeetingVoicePolicy.inviteMode(server: nil, current: "free", changed: false), "free")
    }

    func testMeetingVoiceRequiresRealtimeEvenWithLiveTranscription() throws {
        func available(_ json: String) throws -> Bool {
            let caps = try JSONDecoder().decode(CallCapabilities.self, from: Data(json.utf8))
            return MeetingVoicePolicy.available(in: CallCapabilities.styles(caps))
        }
        XCTAssertFalse(MeetingVoicePolicy.available(in: CallCapabilities.styles(nil)))
        XCTAssertFalse(try available("{}"))
        XCTAssertFalse(try available(#"{"live":{"configured":false},"stt":{"capabilities":["live"]}}"#))
        XCTAssertTrue(try available(#"{"live":{"configured":true}}"#))
        XCTAssertTrue(try available(#"{"live":{"configured":true},"stt":{"capabilities":["batch"]}}"#))
    }

    func testMeetingJoinDefaultsOffAndIsRememberedOnlyForLandingStarts() throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertFalse(MeetingVoicePolicy.autoInvite(landing: true, defaults: defaults))
        defaults.set(true, forKey: "parley.meetingJoin")
        XCTAssertFalse(MeetingVoicePolicy.autoInvite(landing: false, defaults: defaults))
        XCTAssertTrue(MeetingVoicePolicy.autoInvite(landing: true, defaults: defaults))
        defaults.set(false, forKey: MeetingVoicePolicy.joinKey)
        XCTAssertFalse(MeetingVoicePolicy.autoInvite(landing: true, defaults: defaults))
    }

    func testMeetingVoiceFailuresUseShortLocalReasons() {
        XCTAssertEqual(MeetingVoiceFailure.serverError(code: "forbidden").message, "Agent unavailable — invitation refused")
        XCTAssertEqual(MeetingVoiceFailure.speakControl.message, "Agent unavailable — no speak control")
        XCTAssertEqual(MeetingVoiceFailure.socket.message, "Agent unavailable — connection failed")
        XCTAssertEqual(MeetingVoiceFailure.serverError(code: "unknown\nserver detail").message, "Agent unavailable — voice server error")
    }

    func testDraftToDiarizedKeepsSlotAndMinute() {
        let draft = MeetingBubble.parse("**[+0:12]** Rough words.\n\nMore words.")
        let final = MeetingBubble.parse("""
        **Lee (Speaker 0)** [0:12]: One. Two? Three!

        **Lee (Speaker 0)** [0:59]: Next.

        **Speaker 1** [1:02]: New voice.

        **You** [1:15]: Thanks.
        """)
        XCTAssertEqual(draft.map(\.id), Array(final.prefix(2)).map(\.id))
        XCTAssertTrue(draft.allSatisfy { $0.name == nil && $0.draft })
        XCTAssertEqual(final.map(\.header), [true, false, false, true, true])
        XCTAssertEqual(final.map(\.speaker), ["0", "0", "0", "1", nil])
        XCTAssertEqual(final.map(\.name), ["Lee", "Lee", "Lee", nil, "You"])
        XCTAssertEqual(final.map(\.timestamp), [12, nil, nil, 62, nil])
        XCTAssertEqual(draft.first?.unnamedLabel, "Unknown speaker")
        XCTAssertEqual(final[3].unnamedLabel, "Speaker 1")
        XCTAssertEqual(final.first?.text, "One. Two?")
    }

    func testLiveMinutesAndFlags() {
        let start = Date(timeIntervalSince1970: 55)
        let rows = MeetingBubble.parse("**[+0:01]** A\n\n**[MARK 0:02]**\n\n**[+0:06]** B", start: start)
        XCTAssertEqual(rows.map(\.timestamp), [1, nil, 6])
        XCTAssertEqual(rows.map(\.note), [false, true, false])
    }

    func testMeetingParticipantAndOwner() {
        let rows = MeetingBubble.parse("""
        **You (Speaker 1)** [0:03]: Hello.

        **Atlas (Agent)** [0:05]: Hello. How may (cut off)

        **Lee (Speaker 2)** [0:06]: Welcome.
        """)
        XCTAssertEqual(rows.map(\.name), ["You", "Atlas", "Lee"])
        XCTAssertEqual(rows.map(\.paletteIndex), [1, nil, 2])
        XCTAssertEqual(rows.filter(\.isAgent).map(\.text), ["Hello. How may (cut off)"])
    }

    func testPrivateSuffixIsInertAndEndsAtNewline() {
        XCTAssertEqual(ReplyPart.split("Public. PRIVATE: <img>\r\nprivate: phone\nMore UNPRIVATE: ok"), [
            ReplyPart(text: "Public.", locked: false), ReplyPart(text: "<img>", locked: true),
            ReplyPart(text: "phone", locked: true), ReplyPart(text: "More UNPRIVATE: ok", locked: false)
        ])
        XCTAssertEqual(agentName(nil), "Agent")
        XCTAssertEqual(agentName("  "), "Agent")
        XCTAssertEqual(agentName(" Atlas "), "Atlas")
    }

    func testLegacyMeetingFoldsOnlyFirstReply() {
        var row = MessageRow(id: 1, role: "user", content: "[voice] [Meeting with other people present.]\n[Request from the meeting]\nBook it")
        row.origin = "live_ask"
        let items = TranscriptItem.fold([row, MessageRow(id: 2, role: "assistant", content: "Done"),
                                        MessageRow(id: 3, role: "assistant", content: "Next")])
        XCTAssertEqual(items.count, 2)
        guard case .liveAsk(_, let ask) = items.first else { return XCTFail() }
        XCTAssertEqual(ask.summary(), "Asked the agent: Book it")
        XCTAssertEqual(ask.reply, "Done")
    }

    func testScopedMeetingPairsOutOfOrderAndRejectsOtherGeneration() {
        var meta = LiveMetadata(version: 1, live_call: "peer", generation: 2, kind: "ask")
        meta.call_id = "a"
        meta.meeting = true
        meta.request = "Where?"
        var ask = MessageRow(id: 3, role: "user", content: "opaque")
        ask.origin = "live_ask"
        ask.liveMetadata = meta
        var reply = MessageRow(id: 1, role: "assistant", content: "Paris. PRIVATE: hotel")
        reply.liveMetadata = meta
        var other = MessageRow(id: 2, role: "assistant", content: "Madrid")
        other.liveMetadata = LiveMetadata(version: 1, live_call: "peer", generation: 1, kind: "ask", call_id: "a")
        meta.context = ["Voice: Which city?"]
        reply.liveMetadata = meta
        let early = TranscriptItem.fold([reply])
        guard case .liveAsk(_, let pending) = early.first else { return XCTFail() }
        XCTAssertEqual(pending.context, ["Voice: Which city?"])
        XCTAssertEqual(pending.reply, reply.content)
        let items = TranscriptItem.fold([reply, other, ask])
        XCTAssertEqual(items.count, 2)
        guard case .liveAsk(_, let folded) = items.last else { return XCTFail() }
        XCTAssertEqual(folded.reply, reply.content)
    }

    func testPCMAcrossTapBoundariesAndGaps() {
        for rate in [44100, 48000] {
            var pcm = MeetingPCM()
            let samples = [Float](repeating: -0.5, count: rate / 100)
            func push(_ time: Double) -> [Data] {
                samples.withUnsafeBufferPointer { pcm.push($0, rate: Double(rate), at: time) }
            }
            XCTAssertTrue(push(10).isEmpty)
            XCTAssertTrue(push(20).isEmpty)
            let packets = push(20.01)
            XCTAssertEqual(packets.count, 1)
            XCTAssertEqual(packets.first?.count, 960)
            XCTAssertEqual(packets.first.map { Array($0.prefix(2)) }, [0, 192])
        }
    }

    func testLiveProfileKeepsEmptyNameSeparateFromDisplayFallback() {
        let defaults = LiveAgentProfile.fields([:])
        XCTAssertEqual(defaults["agentLabel"] as? String, "")
        XCTAssertEqual(defaults["meetingAgentSpeak"] as? String, "addressed")
        let fields = LiveAgentProfile.fields(["agentName": "Atlas", "meetingAgentSpeak": "free"])
        XCTAssertEqual(fields["agentLabel"] as? String, "Atlas")
        XCTAssertEqual(fields["meetingAgentSpeak"] as? String, "free")
    }

    func testRelayKeepsAudioAndTracksPacketEnd() {
        var pcm = MeetingPCM()
        let samples = [Float](repeating: 0.25, count: 500)
        for time in [10.0, 10.5] {
            let frames = samples.withUnsafeBufferPointer { pcm.push($0, rate: 24000, at: time) }
            XCTAssertEqual(frames, [Data(Array(repeating: [UInt8(0), 32], count: 480).joined())])
            XCTAssertEqual(pcm.packetEnd, time + 0.020, accuracy: 1e-8)
        }
    }

    func testOldRepliesCannotResumeAfterMute() {
        var replies = MeetingReplies()
        let packet = Data([0, 0, 1, 2]) + Data(count: 960)
        XCTAssertFalse(replies.accepts(packet))
        XCTAssertTrue(replies.begin(258))
        XCTAssertTrue(replies.accepts(packet))
        XCTAssertFalse(replies.accepts(Data(packet.dropLast())))
        replies.interrupt()
        XCTAssertFalse(replies.begin(258))
        XCTAssertFalse(replies.accepts(packet))
        XCTAssertTrue(replies.begin(259))
        XCTAssertFalse(replies.accepts(packet))
    }
}
