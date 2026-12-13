import AVFoundation
import XCTest
@testable import ParleyCore

final class TranscriptMergeTests: XCTestCase {
    private func row(_ id: Int, _ role: String = "assistant", _ text: String = "x") -> MessageRow {
        MessageRow(id: id, role: role, content: text)
    }

    /// 2026-12-13 device crash: a page mixes state.db ids with time-based ids a million times larger, in display
    /// order. Comparing ids kept every cached row AND added the page again; the list then saw duplicate ids.
    func testRefreshOfAPageWithUnorderedIDsDoesNotDuplicate() {
        let page = [row(1_796_905_305_465), row(250_473), row(250_479), row(1_796_906_311_170), row(252_503)]
        let merged = TranscriptMerge.merged(existing: page, newest: page)
        XCTAssertEqual(merged.rows.map(\.id), page.map(\.id))
        XCTAssertEqual(Set(merged.rows.map(\.id)).count, merged.rows.count)
    }

    func testNewestPageReplacesTheOverlapAndKeepsOlderRows() {
        let held = [row(10), row(11), row(1_796_000_000_000), row(12), row(13)]
        let page = [row(12), row(13), row(14)]
        let merged = TranscriptMerge.merged(existing: held, newest: page)
        XCTAssertEqual(merged.rows.map(\.id), [10, 11, 1_796_000_000_000, 12, 13, 14])
        XCTAssertFalse(merged.replaced)
    }

    func testAPageThatNoLongerOverlapsStartsAgain() {
        let merged = TranscriptMerge.merged(existing: [row(1), row(2)], newest: [row(50), row(51)])
        XCTAssertEqual(merged.rows.map(\.id), [50, 51])
        XCTAssertTrue(merged.replaced)
    }

    func testAPageRepeatingARowIsDeduplicated() {
        let merged = TranscriptMerge.merged(existing: [], newest: [row(1), row(2), row(1)])
        XCTAssertEqual(merged.rows.map(\.id), [1, 2])
    }

    /// 2026-12-13 on device: right after a send, the user's message and the reply each showed twice for a moment.
    func testAMessageListedFromTheBufferAndAsASavedRowShowsOnce() {
        let page = [
            MessageRow(id: 1_797_189_540_100, role: "user", content: "Test session. Hi there", timestamp: 1_797_189_540),
            MessageRow(id: 253_001, role: "user", content: "Test session. Hi there", timestamp: 1_797_189_541, parleyID: "umsg_1"),
            MessageRow(id: 1_797_189_545_200, role: "assistant", content: "👋", timestamp: 1_797_189_545),
            MessageRow(id: 253_002, role: "assistant", content: "👋", timestamp: 1_797_189_546, parleyID: "msg_1"),
        ]
        XCTAssertEqual(TranscriptMerge.merged(existing: [], newest: page).rows.map(\.id), [253_001, 253_002])
    }

    /// 2026-12-13 on device: a dictated message showed twice. Its saved text carries "[voice] ", and the in-flight
    /// copy may come with no time or with milliseconds.
    func testADictatedMessageAndItsCopyShowOnceWithoutTheVoiceMark() {
        let page = [
            MessageRow(id: 1_797_198_660_000, role: "user", content: "[voice] Woo. That worked.", timestamp: nil),
            MessageRow(id: 253_101, role: "user", content: "[voice] Woo. That worked.", timestamp: 1_797_198_661, parleyID: "umsg_9"),
            MessageRow(id: 1_797_198_665_000, role: "assistant", content: "🎉", timestamp: 1_797_198_665_123),
            MessageRow(id: 253_102, role: "assistant", content: "🎉", timestamp: 1_797_198_666, parleyID: "msg_9"),
        ]
        let rows = TranscriptMerge.merged(existing: [], newest: page).rows
        XCTAssertEqual(rows.map(\.id), [253_101, 253_102])
        guard case .user(let message) = TranscriptItem.fold(rows)[0] else { return XCTFail("expected the user's message") }
        XCTAssertEqual(message.text, "Woo. That worked.")
    }

    func testTheSameWordsSaidTwiceAreTwoMessages() {
        let page = [
            MessageRow(id: 10, role: "user", content: "yes", timestamp: 100, parleyID: "umsg_a"),
            MessageRow(id: 11, role: "assistant", content: "ok", timestamp: 101, parleyID: "msg_a"),
            MessageRow(id: 12, role: "user", content: "yes", timestamp: 130, parleyID: "umsg_b"),
            MessageRow(id: 13, role: "assistant", content: "ok", timestamp: 131, parleyID: "msg_b"),
        ]
        XCTAssertEqual(TranscriptMerge.dropTwins(page).map(\.id), [10, 11, 12, 13])
    }

    func testNewerPageGoesBelowWithoutRepeats() {
        let rows = TranscriptMerge.appended(newer: [row(4), row(5), row(1_796_000_000_001)], to: [row(3), row(4)])
        XCTAssertEqual(rows.map(\.id), [3, 4, 5, 1_796_000_000_001])
    }

    func testAWindowPageCarriesItsCursors() throws {
        let json = #"{"messages":[{"id":42871,"role":"user","content":"x","timestamp":1,"parley_id":"umsg_1"}],"firstId":42871,"hasMore":false,"targetFound":true,"lastId":42907,"hasMoreNewer":true,"turnActive":false}"#
        let page = try JSONDecoder().decode(MessagePage.self, from: Data(json.utf8))
        XCTAssertEqual(page.lastId, 42907)
        XCTAssertEqual(page.hasMoreNewer, true)
        XCTAssertEqual(page.targetFound, true)
    }

    func testOlderPageGoesOnTopWithoutRepeats() {
        let rows = TranscriptMerge.prepended(older: [row(1), row(2), row(3)], to: [row(3), row(4)])
        XCTAssertEqual(rows.map(\.id), [1, 2, 3, 4])
    }
}

final class TranscriptFoldTests: XCTestCase {
    func testToolRowsCollapseIntoOneRunAndEmptyAssistantRowsVanish() {
        let rows = [
            MessageRow(id: 1, role: "user", content: "hi"),
            MessageRow(id: 2, role: "assistant", content: ""),            // carries tool calls only
            MessageRow(id: 3, role: "tool", content: "{}", toolName: "terminal"),
            MessageRow(id: 4, role: "tool", content: "{}", toolName: "web_extract"),
            MessageRow(id: 5, role: "session_meta", content: ""),
            MessageRow(id: 6, role: "assistant", content: " Done. "),
        ]
        let items = TranscriptItem.fold(rows)
        XCTAssertEqual(items.count, 3)
        guard case .tools(let id, let steps) = items[1] else { return XCTFail("expected a tool run") }
        XCTAssertEqual(id, 3)
        XCTAssertEqual(steps.map(\.name), ["terminal", "web_extract"])
        guard case .assistant(let reply) = items[2] else { return XCTFail("expected the reply") }
        XCTAssertEqual(reply.text, "Done.")
        XCTAssertEqual(Set(items.map(\.id)).count, items.count)
    }

    func testUserBubbleHidesTheNotesWrittenForTheModel() {
        let raw = "Is this plant ok?\n\n[Image attached at: /home/x/.hermes/cache/documents/parley-attach-ur5fuhxs.jpg]\n[screenshot]"
        XCTAssertEqual(TranscriptItem.stripSpeakerPrefix(raw), "Is this plant ok?\n📎 1 attachment")
    }

    func testUserBubbleHidesAnInlinedPDFAndMemoryContext() {
        let raw = "file this pls\n\n[PDF attached: return.pdf — 81 pages.]\npage one text\npage two text\n[end of PDF: return.pdf]\n<memory-context>secret recall</memory-context>"
        XCTAssertEqual(TranscriptItem.stripSpeakerPrefix(raw), "file this pls\n📎 1 attachment")
    }

    func testARowWithRealAttachmentsDoesNotAlsoGetTheStandInNote() throws {
        let json = #"{"id":7,"role":"user","content":"look\n[Image attached at: /tmp/x.jpg]\n[screenshot]","timestamp":1797176566,"parley_id":"umsg_1","attachments":[{"idx":0,"fileName":"x.jpg","mimeType":"image/jpeg","size":10,"url":"/api/parley/uploads/umsg_1/0"}]}"#
        let row = try JSONDecoder().decode(MessageRow.self, from: Data(json.utf8))
        guard case .user(let message) = TranscriptItem.fold([row])[0] else { return XCTFail("expected a user message") }
        XCTAssertEqual(message.text, "look")
        XCTAssertEqual(message.key, "umsg_1")
        XCTAssertEqual(message.attachments.first?.url, "/api/parley/uploads/umsg_1/0")
        XCTAssertEqual(message.date, Date(timeIntervalSince1970: 1797176566))
    }

    func testACronResultIsSplitIntoJobNameAndOutput() {
        let text = "Cronjob Response: R2 Pulse — morning and evening briefing\n(job_id: fddb9e189342)\n-------------\n\nR2 Pulse — Fri 11 Dec\n\n**Actionables**\n- one\n\nTo stop or manage this job, send me a new message (e.g. \"stop reminder R2 Pulse\")."
        let items = TranscriptItem.fold([MessageRow(id: 1, role: "assistant", content: text)])
        guard case .assistant(let message) = items[0] else { return XCTFail("expected a reply") }
        XCTAssertEqual(message.cronJob, "R2 Pulse — morning and evening briefing")
        XCTAssertEqual(message.text, "R2 Pulse — Fri 11 Dec\n\n**Actionables**\n- one")
    }

    func testAnOrdinaryReplyIsNotACronResult() {
        XCTAssertNil(Message.splitCron("Cronjob Response: looks like one but has no job id line"))
        XCTAssertNil(Message.splitCron("About the Cronjob Response: format"))
    }

    func testAToolStepCarriesWhatWasAskedAndWhatCameBack() throws {
        let asked = #"{"id":2,"role":"assistant","content":"","timestamp":1,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"skill_view","arguments":"{\"name\":\"slack-api\",\"limit\":20}"}}]}"#
        let answered = #"{"id":3,"role":"tool","content":"{\"success\": true}","timestamp":2,"toolName":"skill_view","tool_call_id":"call_1","truncated":true}"#
        let rows = try [asked, answered].map { try JSONDecoder().decode(MessageRow.self, from: Data($0.utf8)) }
        guard case .tools(_, let steps) = TranscriptItem.fold(rows)[0] else { return XCTFail("expected a tool run") }
        XCTAssertEqual(steps.count, 1)
        XCTAssertEqual(steps[0].argumentSummary, "limit: 20 · name: slack-api")
        XCTAssertEqual(steps[0].result, #"{"success": true}"#)
        XCTAssertTrue(steps[0].truncated)
        // Rows are cached on disk in our own encoding; the tool calls must survive that round trip.
        let cached = try JSONDecoder().decode([MessageRow].self, from: JSONEncoder().encode(rows))
        XCTAssertEqual(cached[0].toolCalls, rows[0].toolCalls)
    }

    func testOrdinaryBracketsSurvive() {
        XCTAssertEqual(TranscriptItem.stripSpeakerPrefix("see [the doc](http://x) and a [screenshot] mid-line"),
                       "see [the doc](http://x) and a [screenshot] mid-line")
    }
}

final class SSEParserTests: XCTestCase {
    func testFramesBecomeEnvelopesAndTheCursorAdvances() {
        var parser = SSEParser()
        var events: [LiveEvent] = []
        for line in [
            "retry: 5000",
            "id: 41", "event: reply_delta", #"data: {"type":"reply_delta","chat_id":"parley:a","message_id":"m1","text":"Hel"}"#,
            ": ka",
            "id: 42", "event: tool_call", #"data: {"type":"tool_call","chat_id":"parley:a","call_id":"c","tool_name":"terminal","args":{"x":1}}"#,
            "event: replay_gap", #"data: {"cursor":7,"oldest":30,"last":42}"#,
        ] {
            if let event = parser.consume(line) { events.append(event) }
        }
        XCTAssertEqual(events.count, 3)
        guard case .envelope(let first) = events[0], case .envelope(let second) = events[1], case .gap = events[2] else {
            return XCTFail("unexpected events")
        }
        XCTAssertEqual(first.text, "Hel")
        XCTAssertEqual(first.chatID, "parley:a")
        XCTAssertEqual(second.toolName, "terminal")
        XCTAssertEqual(parser.cursor, 42, "a control frame without an id must not move the cursor")
    }

    func testGarbageDataIsSkippedNotFatal() {
        var parser = SSEParser()
        XCTAssertNil(parser.consume("event: reply_delta"))
        XCTAssertNil(parser.consume("data: not json"))
        XCTAssertNotNil(parser.consume(#"data: {"type":"typing","chat_id":"parley:a"}"#))
    }
}

final class ChatSectionTests: XCTestCase {
    private func chat(_ id: String, _ iso: String) -> ChatSummary {
        ChatSummary(chatID: id, source: "parley", title: id, messageCount: 1, lastActiveAt: iso, firstUserMessage: nil)
    }

    func testPinnedFirstThenByDay() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let now = ISO8601DateFormatter().date(from: "2026-12-13T18:00:00Z")!
        let chats = [
            chat("a", "2026-12-13T17:00:00.000Z"), chat("b", "2026-12-13T01:00:00.000Z"),
            chat("c", "2026-12-12T23:59:00.000Z"), chat("d", "2026-12-08T10:00:00.000Z"),
            chat("e", "2026-11-20T10:00:00.000Z"), chat("f", "2026-08-01T10:00:00.000Z"),
        ]
        let sections = ChatSection.group(chats, pinned: ["e", "gone", "b"], now: now, calendar: calendar)
        XCTAssertEqual(sections.map(\.title), ["Pinned", "Today", "Yesterday", "This week", "Older"])
        XCTAssertEqual(sections[0].chats.map(\.chatID), ["e", "b"], "pin order, unknown pins ignored")
        XCTAssertEqual(sections[1].chats.map(\.chatID), ["a"], "a pinned chat is not listed twice")
        XCTAssertEqual(sections[2].chats.map(\.chatID), ["c"])
        XCTAssertEqual(sections[3].chats.map(\.chatID), ["d"])
        XCTAssertEqual(sections[4].chats.map(\.chatID), ["f"])
    }
}

final class ComposerDraftTests: XCTestCase {
    func testClearThenRestoreGivesTheTextBack() {
        var draft = ComposerDraft(text: "a long dictated thought")
        XCTAssertTrue(draft.clear())
        XCTAssertEqual(draft.text, "")
        XCTAssertTrue(draft.canRestore)
        XCTAssertTrue(draft.restore())
        XCTAssertEqual(draft.text, "a long dictated thought")
        XCTAssertFalse(draft.canRestore)
    }

    func testRestoreAppendsToWhatWasTypedSince() {
        var draft = ComposerDraft(text: "first")
        _ = draft.clear()
        draft.text = "typed after  \n"
        XCTAssertTrue(draft.restore())
        XCTAssertEqual(draft.text, "typed after\n\nfirst")
    }

    func testClearingNothingDoesNotDestroyTheUndoBuffer() {
        var draft = ComposerDraft(text: "keep me")
        _ = draft.clear()
        draft.text = "   "
        XCTAssertFalse(draft.clear())
        XCTAssertEqual(draft.cleared, "keep me")
    }

    func testDraftAndUndoBufferSurviveARelaunchPerChat() {
        let defaults = UserDefaults(suiteName: "parley-draft-test-\(UUID().uuidString)")!
        var draft = ComposerDraft(text: "one")
        _ = draft.clear()
        draft.text = "two"
        draft.save(chat: "parley:a", to: defaults)
        XCTAssertEqual(ComposerDraft.load(chat: "parley:a", from: defaults), draft)
        XCTAssertEqual(ComposerDraft.load(chat: "parley:b", from: defaults), ComposerDraft())
    }
}

@MainActor
final class PinnedOrderTests: XCTestCase {
    func testMovingAPinnedChatDown() {
        // Same arithmetic SwiftUI's onMove uses: move index 0 to "before index 3".
        var order = ["a", "b", "c", "d"]
        let source = IndexSet(integer: 0), destination = 3
        let moving = source.map { order[$0] }
        let before = source.filter { $0 < destination }.count
        for index in source.sorted(by: >) { order.remove(at: index) }
        order.insert(contentsOf: moving, at: destination - before)
        XCTAssertEqual(order, ["b", "c", "a", "d"])
    }
}

final class SpeechTextTests: XCTestCase {
    func testMarkdownLinksAndEmojiAreNotReadOut() {
        let reply = "**Yes.** Use the `E27` bulb 👍\n\n- [Philips two-pack](https://www.amazon.co.uk/x?y=1)\n- see https://example.com/long/path\n\n```swift\nlet x = 1\n```"
        XCTAssertEqual(SpeechText.clean(reply), "Yes. Use the E27 bulb Philips two-pack see (link) [code block]")
    }

    func testChunksBreakAtSentencesAndStayUnderTheLimit() {
        let sentence = "This is a sentence of moderate length that says something useful."
        let text = Array(repeating: sentence, count: 12).joined(separator: " ")
        let chunks = SpeechText.chunks(text)
        XCTAssertGreaterThan(chunks.count, 2)
        XCTAssertTrue(chunks.allSatisfy { $0.count <= SpeechText.chunkMax && $0.hasSuffix(".") })
        XCTAssertLessThanOrEqual(chunks[0].count, SpeechText.firstChunkMax, "the opening piece is short so speech starts quickly")
        XCTAssertEqual(chunks.joined(separator: " "), text, "nothing lost or reordered")
    }

    func testOneVeryLongSentenceIsCutAtSpaces() {
        let text = Array(repeating: "word", count: 200).joined(separator: " ")
        let chunks = SpeechText.chunks(text)
        XCTAssertTrue(chunks.allSatisfy { $0.count <= SpeechText.chunkMax && !$0.hasPrefix(" ") && !$0.hasSuffix(" ") })
        XCTAssertEqual(chunks.joined(separator: " "), text)
    }

    func testNothingToSay() {
        XCTAssertEqual(SpeechText.chunks(SpeechText.clean("👍")), [])
    }
}

final class SearchResultsTests: XCTestCase {
    func testServerSearchResponseIsRead() {
        let json = #"{"sessions":[{"id":"parley:a","source":"parley","title":"Meeting: Last Week","snippet":"Recording started","messageCount":9,"lastMessageAt":1790732067.5,"match":"title"}],"hits":[{"session_id":"parley:b","message_id":"umsg_1","row_id":42888,"role":"user","snippet":"…a full week. If h","timestamp":1779650855.2,"session_title":"Airbnb Value","more_in_session":2}],"artifacts":[]}"#
        let results = SearchResults.parse(Data(json.utf8))
        XCTAssertEqual(results.chats.map(\.title), ["Meeting: Last Week"])
        XCTAssertEqual(results.messages.first?.chatID, "parley:b")
        XCTAssertEqual(results.messages.first?.messageKey, "umsg_1")
        XCTAssertEqual(results.messages.first?.date, Date(timeIntervalSince1970: 1779650855.2))
        XCTAssertTrue(SearchResults.parse(Data("not json".utf8)).isEmpty)
    }
}

final class MP3StreamDecoderTests: XCTestCase {
    private func fixture() throws -> (data: Data, url: URL) {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "speech", withExtension: "mp3", subdirectory: "Fixtures"))
        return (try Data(contentsOf: url), url)
    }

    /// Real speech from the server, fed in the small slices a network delivers: all of it must come out as sound.
    func testSpeechArrivingInSmallSlicesDecodesToItsFullLength() throws {
        let (data, url) = try fixture()
        let whole = try AVAudioFile(forReading: url)
        let decoder = MP3StreamDecoder()
        var buffers = 0
        var firstBufferAfterBytes: Int?
        var fed = 0
        decoder.onBuffer = { _ in
            buffers += 1
            if firstBufferAfterBytes == nil { firstBufferAfterBytes = fed }
        }
        var offset = 0
        while offset < data.count {
            let slice = data.subdata(in: offset..<min(offset + 700, data.count))
            fed += slice.count
            decoder.feed(slice)
            offset += slice.count
        }
        let format = try XCTUnwrap(decoder.outputFormat)
        XCTAssertEqual(format.sampleRate, whole.processingFormat.sampleRate)
        let seconds = Double(decoder.decodedFrames) / format.sampleRate
        let expected = Double(whole.length) / whole.processingFormat.sampleRate
        XCTAssertEqual(seconds, expected, accuracy: 0.15, "decoded \(seconds) s of a \(expected) s clip")
        XCTAssertGreaterThan(buffers, 5, "sound must come out progressively, not in one lump at the end")
        XCTAssertLessThan(try XCTUnwrap(firstBufferAfterBytes), 6_000, "the first sound must be available after the first few kilobytes")
    }
}

/// Against a real server (skipped unless PARLEY_SERVER is set): how soon after asking does the first sound exist,
/// and does speech arrive faster than it plays?
final class SpeechStreamingLiveTests: XCTestCase {
    func testTimeToFirstSound() async throws {
        guard let server = ProcessInfo.processInfo.environment["PARLEY_SERVER"], let base = URL(string: server) else {
            throw XCTSkip("set PARLEY_SERVER to run")
        }
        let api = ParleyAPI(base: base)
        let text = "Not just the processor, but most of the extras are not important for your use. Assuming you mean the eleven inch iPad Air, the main differences are the screen, the processor and pencil support."
        for piece in [SpeechText.chunks(text)[0], text] {
            let started = Date()
            let fetch = SpeechFetch(request: api.speechRequest(for: piece, voice: "aura-2-thalia-en"))
            let decoder = MP3StreamDecoder()
            var firstSound: TimeInterval?
            decoder.onBuffer = { _ in if firstSound == nil { firstSound = Date().timeIntervalSince(started) } }
            var read = 0
            while true {
                let part = fetch.read(from: read)
                read += part.data.count
                decoder.feed(part.data)
                XCTAssertFalse(part.failed)
                if part.finished && fetch.read(from: read).data.isEmpty { break }
                try await Task.sleep(for: .milliseconds(20))
            }
            let total = Date().timeIntervalSince(started)
            let seconds = Double(decoder.decodedFrames) / (decoder.outputFormat?.sampleRate ?? 24_000)
            print(String(format: "LIVE %3d chars: first sound %.2f s, all %.1f s of speech arrived in %.2f s", piece.count, firstSound ?? -1, seconds, total))
            XCTAssertLessThan(try XCTUnwrap(firstSound), 2.5)
            XCTAssertLessThan(total, seconds + 2, "speech must arrive at least as fast as it plays")
        }
    }
}

final class TurnMathTests: XCTestCase {
    private let rows = [
        MessageRow(id: 1, role: "user", content: "first", parleyID: "u1"),
        MessageRow(id: 2, role: "assistant", content: "one", parleyID: "a1"),
        MessageRow(id: 3, role: "user", content: "second", parleyID: "u2"),
        MessageRow(id: 4, role: "tool", content: "{}", toolName: "terminal"),
        MessageRow(id: 5, role: "assistant", content: "two", parleyID: "a2"),
        MessageRow(id: 6, role: "user", content: "/title Something", parleyID: "u3"),      // a command, not a turn
        MessageRow(id: 7, role: "user", content: "third", parleyID: "u4"),
        MessageRow(id: 8, role: "assistant", content: "three", parleyID: "a3"),
    ]

    func testRewindCountsTheMessageAndEveryLaterTurnButNotCommands() {
        XCTAssertEqual(TurnMath.userTurns(from: "u4", in: rows), 1)
        XCTAssertEqual(TurnMath.userTurns(from: "u2", in: rows), 2)
        XCTAssertEqual(TurnMath.userTurns(from: "u1", in: rows), 3)
        XCTAssertEqual(TurnMath.userTurns(from: "nope", in: rows), 0, "an unknown message must never produce an undo")
    }

    func testForkUndoesOnlyTheTurnsAfterTheMessage() {
        XCTAssertEqual(TurnMath.userTurns(after: "a3", in: rows), 0, "forking from the latest reply undoes nothing")
        XCTAssertEqual(TurnMath.userTurns(after: "a1", in: rows), 2)
        XCTAssertEqual(TurnMath.userTurns(after: "u2", in: rows), 1, "forking from a user message keeps that message")
        XCTAssertNil(TurnMath.userTurns(after: "nope", in: rows), "not found is not the same as nothing to undo")
    }

    func testTheCopyIsFoundInTheBranchReply() {
        XCTAssertEqual(TurnMath.branchChatID(inReply: "Branched. Open it: https://host:3001/?chat=parley%3Aabc-123 (new session)"), "parley:abc-123")
        XCTAssertEqual(TurnMath.branchChatID(inReply: "[open](/?x=1&chat=parley:zz9)"), "parley:zz9")
        XCTAssertNil(TurnMath.branchChatID(inReply: "No link here, just chatting about chat= nothing"))
    }

    func testDeliveryMarksOnSavedMessages() {
        let items = TranscriptItem.fold(rows)
        let deliveries = items.compactMap { item -> Message.Delivery? in if case .user(let m) = item { return m.delivery } else { return nil } }
        XCTAssertEqual(deliveries, [.seen, .seen, .seen, .seen])
        let unanswered = TranscriptItem.fold(rows + [MessageRow(id: 9, role: "user", content: "fourth", parleyID: "u5")])
        guard case .user(let last) = unanswered.last else { return XCTFail("expected the new message last") }
        XCTAssertEqual(last.delivery, .delivered, "saved but nothing from the agent yet")
    }
}
