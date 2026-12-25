import AVFoundation
import XCTest
@testable import ParleyCore
@testable import ParleySpeech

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

    func testBackgroundReleasesTheSameViewerWithoutAChat() {
        let active = ParleyAPI.visibilityBody(viewerID: "phone", visible: true, chat: "c")
        XCTAssertEqual(active, ["viewer_id": "phone", "state": "visible", "chat_id": "c"])
        let hidden = ParleyAPI.visibilityBody(viewerID: "phone", visible: false, chat: nil)
        XCTAssertEqual(hidden, ["viewer_id": "phone", "state": "hidden"])
    }

    func testStructuredActivityJob() throws {
        let json = #"{"id":"n","kind":"cron","body":"raw","job":{"job_id":"j","task_name":"Daily","body":"result"}}"#
        let item = try JSONDecoder().decode(ActivityItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.title, "Daily")
        XCTAssertEqual(item.body, "result")
    }

    func testStructuredJobWinsAndUserQuotesStayLiteral() throws {
        let json = #"{"id":1,"role":"assistant","kind":"cron","content":"changed format","job":{"job_id":"abc","task_name":"Daily","body":"one\ntwo"}}"#
        let row = try JSONDecoder().decode(MessageRow.self, from: Data(json.utf8))
        guard case .assistant(let message) = TranscriptItem.fold([row])[0] else { return XCTFail("expected reply") }
        XCTAssertEqual(message.cronJob, "Daily")
        XCTAssertEqual(message.text, "one\ntwo")
        let quote = "Cronjob Response: Daily\n(job_id: abc)\n-----\n\none"
        guard case .user(let user) = TranscriptItem.fold([MessageRow(id: 2, role: "user", content: quote)])[0]
        else { return XCTFail("expected user") }
        XCTAssertEqual(user.text, quote)
    }

    func testACronResultIsSplitIntoJobNameAndOutput() {
        let text = "Cronjob Response: Q7 Pulse — morning and evening briefing\n(job_id: 0123456789ab)\n-------------\n\nQ7 Pulse — Fri 11 Dec\n\n**Actionables**\n- one\n\nTo stop or manage this job, send me a new message (e.g. \"stop reminder Q7 Pulse\")."
        let items = TranscriptItem.fold([MessageRow(id: 1, role: "assistant", content: text)])
        guard case .assistant(let message) = items[0] else { return XCTFail("expected a reply") }
        XCTAssertEqual(message.cronJob, "Q7 Pulse — morning and evening briefing")
        XCTAssertEqual(message.text, "Q7 Pulse — Fri 11 Dec\n\n**Actionables**\n- one")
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

    /// 2026-12-15 device report: the agent was already running a tool for the newest message, but its ticks stayed
    /// grey because only SAVED agent rows counted. The turn's start marks it (and anything before it) seen.
    func testARunningTurnMarksItsMessageSeen() {
        var items = TranscriptItem.fold(rows + [MessageRow(id: 9, role: "user", content: "fourth", parleyID: "u5")])
        TranscriptStore.markSeen(through: "u5", in: &items, pendingKeys: [:])
        guard case .user(let last) = items.last else { return XCTFail("expected the new message last") }
        XCTAssertEqual(last.delivery, .seen)

        // A send still in flight is matched through its pending id; a later message stays as it was.
        var live = TranscriptItem.fold(rows) + [
            .user(Message(id: -50, key: nil, text: "queued", date: nil, pending: true, delivery: .accepted)),
            .user(Message(id: -60, key: nil, text: "later", date: nil, pending: true, delivery: .sending)),
        ]
        TranscriptStore.markSeen(through: "p1", in: &live, pendingKeys: [-50: "p1", -60: "p2"])
        let marks = live.suffix(2).compactMap { item -> Message.Delivery? in if case .user(let m) = item { return m.delivery } else { return nil } }
        XCTAssertEqual(marks, [.seen, .sending])
    }
}

final class InsightsTests: XCTestCase {
    func testCronInPlainWords() {
        XCTAssertEqual(Schedule.describe("*/15 * * * *"), "Every 15 minutes")
        XCTAssertEqual(Schedule.describe("0 7 * * *"), "Daily at 07:00")
        XCTAssertEqual(Schedule.describe("0 8,20 * * *"), "Daily at 08:00 and 20:00")
        XCTAssertEqual(Schedule.describe("17 3 * * *"), "Daily at 03:17")
        XCTAssertEqual(Schedule.describe("0 * * * *"), "Every hour")
        XCTAssertEqual(Schedule.describe("30 9 * * 1-5"), "Weekdays at 09:30")
        XCTAssertEqual(Schedule.describe("0 14 * * 5"), "Fri at 14:00")
        XCTAssertEqual(Schedule.describe("0 0 1 * *"), "0 0 1 * *", "an unusual shape is shown as written, not guessed at")
        XCTAssertEqual(Schedule.describe("every 30m"), "Every 30 minutes")
        XCTAssertEqual(Schedule.describe("every 1h"), "Every hour")
        XCTAssertEqual(Schedule.describe("whenever"), "whenever")
        XCTAssertEqual(Schedule.describe(nil), "No schedule")
    }

    func testAJobFromTheServerIsRead() throws {
        let json = #"{"object":"list","data":[{"id":"0ea6fe323255","name":"Notion rollover","schedule":"0 7 * * *","enabled":true,"state":"scheduled","next_run_at":"2026-12-14T07:00:00+00:00","last_run_at":"2026-12-13T07:00:54+00:00","last_status":"ok","last_error":null,"prompt":"Daily…","deliver":"origin","model":"","provider":"","skills":["gog"],"origin":{"platform":"parley"},"last_run":{"id":"8a40","status":"succeeded","started_at":"x","finished_at":"y","duration_ms":7654,"error":null,"delivery":{"status":"none"}}}],"options":{},"default_model":"m"}"#
        let jobs = try JSONDecoder().decode(JobList.self, from: Data(json.utf8)).data
        XCTAssertEqual(jobs[0].name, "Notion rollover")
        XCTAssertFalse(jobs[0].isPaused)
        XCTAssertFalse(jobs[0].hasError)
        XCTAssertEqual(jobs[0].nextRun, ISO8601DateFormatter().date(from: "2026-12-14T07:00:00Z"))
    }

    func testJobsAreGroupedByWhenTheyRun() throws {
        var calendar = Calendar(identifier: .gregorian); calendar.timeZone = TimeZone(identifier: "UTC")!
        let now = ISO8601DateFormatter().date(from: "2026-12-13T18:00:00Z")!
        func job(_ id: String, next: String?, last: String? = nil, enabled: Bool = true) -> Job {
            Job(id: id, name: id, schedule: nil, enabled: enabled, state: enabled ? "scheduled" : "paused", nextRunAt: next, lastRunAt: last,
                lastStatus: "ok", lastError: nil, prompt: nil, deliver: nil, model: nil, skills: nil, lastRun: nil)
        }
        let groups = Schedule.group([
            job("tonight", next: "2026-12-13T20:00:00Z", last: "2026-12-13T08:00:00Z"), job("tomorrow", next: "2026-12-14T07:00:00Z"),
            job("nextweek", next: "2026-12-20T07:00:00Z"), job("off", next: nil, enabled: false),
        ], now: now, calendar: calendar)
        XCTAssertEqual(groups.map(\.title), ["Ran recently", "Later today", "Tomorrow", "Later", "Paused"])
        XCTAssertEqual(groups.map { $0.jobs.map(\.id) }, [["tonight"], ["tonight"], ["tomorrow"], ["nextweek"], ["off"]])
    }

    func testUsageTotals() throws {
        let json = #"{"object":"usage","period_days":30,"daily":[{"day":"2026-12-12","input_tokens":100,"output_tokens":10,"cache_read_tokens":900,"reasoning_tokens":0,"estimated_cost":0.5,"actual_cost":0,"sessions":3,"api_calls":7}],"by_model":[{"model":"gpt-6-astra","provider":"openai-codex","input_tokens":100,"output_tokens":10,"cache_read_tokens":900,"reasoning_tokens":0,"estimated_cost":0.5,"actual_cost":0,"sessions":3,"api_calls":7,"last_used_at":1797000000.0}],"totals":{"input_tokens":100,"output_tokens":10,"cache_read_tokens":900,"reasoning_tokens":0,"estimated_cost":0.5,"actual_cost":0,"sessions":3,"api_calls":7}}"#
        let usage = try JSONDecoder().decode(UsageReport.self, from: Data(json.utf8))
        XCTAssertEqual(usage.totals.processed, 110)
        XCTAssertEqual(usage.totals.cacheHitRate, 0.9, accuracy: 0.0001)
        XCTAssertEqual(usage.byModel[0].id, "openai-codex/gpt-6-astra")
        XCTAssertEqual(Format.compact(55_307_936), "55.3M")
        XCTAssertEqual(Format.compact(9_812), "9.8k")
    }

    func testSettingsRowsOfEveryTypeAreRead() throws {
        let json = #"[{"id":"model","category":"Agent","type":"enum","value":"openai-codex:gpt-6-astra","options":[{"value":"openai-codex:gpt-5.6-luna","label":"gpt-5.6-luna","group":"ChatGPT"}]},{"id":"memory_recall_max_tokens","group":"Memory","type":"slider","value":4096,"min":200,"max":16000,"step":100,"advanced":true},{"id":"memory_enabled","type":"toggle","value":true},{"id":"memory_status","type":"text","value":"active","readonly":true},{"id":"preferred_models","type":"string-list","value":["a","b"]}]"#
        let rows = try JSONDecoder().decode([SettingDef].self, from: Data(json.utf8))
        XCTAssertEqual(rows.map(\.type), ["enum", "slider", "toggle", "text", "string-list"])
        XCTAssertEqual(rows[0].value.string, "openai-codex:gpt-6-astra")
        XCTAssertEqual(rows[1].value.number, 4096)
        XCTAssertEqual(rows[2].value.bool, true)
        XCTAssertEqual(rows[4].value.strings, ["a", "b"])
        XCTAssertEqual(rows[1].title, "Memory Recall Max Tokens")
        XCTAssertEqual(JSONValue.number(4096).plain as? Int, 4096, "whole numbers are sent back as integers")
    }
}

final class HealthChecksTests: XCTestCase {
    func testBackupLinesAreReadOutOfTheReport() throws {
        let json = #"{"id":"hermes","name":"hermes health","worst":"WARN","report":"⚠️ hermes health — server\nWARN prompt_head — 21872 head tokens\nOK   backup_age — last run 5h ago ok=True\nOK   backup_growth — local repo 8.57 GB, +46 MB since the previous run\nnot a check line"}"#
        let item = try JSONDecoder().decode(HealthItem.self, from: Data(json.utf8))
        let checks = item.checks(prefix: "backup_")
        XCTAssertEqual(checks.map(\.name), ["backup_age", "backup_growth"])
        XCTAssertEqual(checks.last?.detail, "local repo 8.57 GB, +46 MB since the previous run")
        XCTAssertEqual(item.checks(prefix: "prompt").first?.status, "WARN")
    }
}

final class MeetingLedgerTests: XCTestCase {
    private func entry(registered: Bool = false, activated: Bool = false, stop: Bool = false) -> LedgerEntry {
        LedgerEntry(id: "cap_1_abcdef", title: "T", linkedChat: "parley:x", mintedSession: true, createdAt: 1,
                    registered: registered, activated: activated, stopRequested: stop)
    }

    func testIDHasTheServersShape() {
        let id = MeetingLedger.mintCaptureID(now: Date(timeIntervalSince1970: 1_797_075_110.906), random: [0xde, 0xd4, 0x27])
        XCTAssertEqual(id, "cap_1797075110906_ded427")
        XCTAssertNotNil(MeetingLedger.mintCaptureID().wholeMatch(of: #/cap_\d{13}_[0-9a-f]{6}/#))
        XCTAssertTrue(MeetingLedger.mintChatID().hasPrefix("parley:"))
        XCTAssertEqual(MeetingLedger.defaultTitle(now: Date(timeIntervalSince1970: 1_797_075_110)), "Meeting 2026-12-12")
    }

    func testStepsRunInOrderAndStopWaitsForTheAudio() {
        XCTAssertEqual(MeetingLedger.nextStep(entry(), recording: true, pendingSegments: 0), .register)
        XCTAssertEqual(MeetingLedger.nextStep(entry(registered: true), recording: true, pendingSegments: 0), .activate)
        XCTAssertEqual(MeetingLedger.nextStep(entry(registered: true, activated: true), recording: true, pendingSegments: 3), .wait)
        // Stop asked for, but audio is still on the phone: the server is not told the meeting is over yet.
        XCTAssertEqual(MeetingLedger.nextStep(entry(registered: true, activated: true, stop: true), recording: false, pendingSegments: 2), .wait)
        XCTAssertEqual(MeetingLedger.nextStep(entry(registered: true, activated: true, stop: true), recording: true, pendingSegments: 0), .wait)
        XCTAssertEqual(MeetingLedger.nextStep(entry(registered: true, activated: true, stop: true), recording: false, pendingSegments: 0), .stop)
        // A meeting stopped before the server ever heard of it is still registered first.
        XCTAssertEqual(MeetingLedger.nextStep(entry(stop: true), recording: false, pendingSegments: 0), .register)
    }

    func testStatusCodesAreReadLikeTheWebRecorder() {
        XCTAssertEqual(MeetingLedger.outcome(of: .register, status: 201), .advance)
        for status in [0, 409, 429, 500, 503] { XCTAssertEqual(MeetingLedger.outcome(of: .register, status: status), .retry, "\(status)") }
        XCTAssertEqual(MeetingLedger.outcome(of: .register, status: 400), .terminal("HTTP 400"))
        XCTAssertEqual(MeetingLedger.outcome(of: .activate, status: 409), .terminal("HTTP 409"))
        XCTAssertEqual(MeetingLedger.outcome(of: .activate, status: 0), .retry)
        XCTAssertEqual(MeetingLedger.outcome(of: .stop, status: 404), .terminal("HTTP 404"))
        XCTAssertEqual(MeetingLedger.outcome(of: .stop, status: 502), .retry)
    }

    func testCaptureRetriesAndQuarantine() {
        for status in [401, 403, 408, 429, 503] {
            for step in [MeetingLedger.Step.activate, .stop] {
                XCTAssertEqual(MeetingLedger.outcome(of: step, status: status), .retry)
            }
            XCTAssertEqual(MeetingLedger.segmentOutcome(status: status, body: nil, rehashes: 0), .retry)
        }
        let mismatch = Data(#"{"code":"sha_mismatch","message":"changed"}"#.utf8)
        XCTAssertEqual(MeetingLedger.segmentOutcome(status: 409, body: mismatch, rehashes: 0), .rehash)
        XCTAssertEqual(MeetingLedger.segmentOutcome(status: 409, body: mismatch, rehashes: 3), .park("sha_mismatch"))
        XCTAssertEqual(MeetingLedger.segmentOutcome(status: 409, body: nil, rehashes: 0), .park("unknown_conflict"))
        XCTAssertEqual(MeetingLedger.segmentOutcome(status: 200, body: nil, rehashes: 0), .ack)
    }

    func testLedgerSurvivesARestart() {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("ledger-\(UUID().uuidString)/ledger.json")
        XCTAssertEqual(MeetingLedger.load(from: url), [])
        let entries = [entry(registered: true), entry(registered: true, activated: true, stop: true)]
        MeetingLedger.save(entries, to: url)
        XCTAssertEqual(MeetingLedger.load(from: url), entries)
    }

    /// A ledger written before the mark button was removed can still hold queued marks. It must load (an
    /// unreadable ledger would lose every meeting it tracks) and the marks must not hold back the stop.
    func testLegacyLedgerWithMarksStillLoadsAndStops() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("ledger-\(UUID().uuidString)/ledger.json")
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let legacy = #"[{"id":"cap_1_abcdef","title":"T","linkedChat":"parley:x","mintedSession":true,"createdAt":1,"registered":true,"activated":true,"stopRequested":true,"marks":[42]}]"#
        try Data(legacy.utf8).write(to: url)
        let loaded = MeetingLedger.load(from: url)
        XCTAssertEqual(loaded, [entry(registered: true, activated: true, stop: true)])
        XCTAssertEqual(MeetingLedger.nextStep(loaded[0], recording: false, pendingSegments: 0), .stop)
    }

    func testDatesAreBucketedLikeTheChatList() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC")!
        let now = Date(timeIntervalSince1970: 1_797_120_000)   // 2026-12-13 00:00 UTC
        let dates: [Date?] = [now.addingTimeInterval(3600), now.addingTimeInterval(-3600), now.addingTimeInterval(-3 * 86400), nil]
        let groups = DateBuckets.group(dates, by: { $0 }, now: now.addingTimeInterval(7200), calendar: calendar)
        XCTAssertEqual(groups.map(\.title), ["Today", "Yesterday", "This week", "Older"])
        XCTAssertEqual(Format.duration(2362), "39 min")
        XCTAssertEqual(Format.duration(5400), "1 h 30 min")
        XCTAssertEqual(Format.duration(40), "40 s")
    }

    func testCaptureListDecodes() throws {
        let json = #"{"id":"cap_1797075110906_ded427","title":"Side letter","linked_chat":"parley:f2","diarize":true,"status":"complete","started_at":1797075111300,"ended_at":1797077474032,"segment_count":53,"total_bytes":9067789,"duration_ms":2362732}"#
        let capture = try JSONDecoder().decode(Capture.self, from: Data(json.utf8))
        XCTAssertEqual(capture.linkedChat, "parley:f2")
        XCTAssertEqual(capture.durationMs, 2_362_732)
        XCTAssertFalse(capture.isLive)
        XCTAssertNoThrow(try JSONDecoder().decode(Capture.self, from: Data(#"{"id":"cap_1"}"#.utf8)))
    }
}

final class MarkdownChunksTests: XCTestCase {
    func testShortTextIsOnePiece() {
        XCTAssertEqual(MarkdownChunks.split("# Title\n\nOne paragraph."), ["# Title\n\nOne paragraph."])
        XCTAssertEqual(MarkdownChunks.split("  \n\n"), [])
    }

    func testCutsOnlyOnBlankLinesAndNeverInsideACodeFence() {
        let paragraph = String(repeating: "word ", count: 60)
        let code = "```\nline one\n\nline three\n```"
        let text = [paragraph, code, paragraph, paragraph].joined(separator: "\n\n")
        let chunks = MarkdownChunks.split(text, target: 200)
        XCTAssertGreaterThan(chunks.count, 2)
        XCTAssertEqual(chunks.joined(separator: "\n\n"), text, "nothing lost or reordered")
        for chunk in chunks { XCTAssertEqual(chunk.components(separatedBy: "```").count % 2, 1, "a fence is never split: \(chunk)") }
    }
}

final class DocsAndAttentionTests: XCTestCase {
    private func envelope(_ json: String) -> Envelope { try! JSONDecoder().decode(Envelope.self, from: Data(json.utf8)) }

    func testDocIDMatchesTheWebApps() {
        // djb2 over UTF-16 units, unsigned, lowercase hex, no padding (docStore.ts).
        XCTAssertEqual(DocID.of(path: nil, title: ""), String(UInt32(bitPattern: "title:".utf16.reduce(Int32(5381)) { ($0 &<< 5) &+ $0 &+ Int32($1) }), radix: 16))
        XCTAssertEqual(DocID.of(path: "a", title: "ignored"), "2b606")          // 5381*33 + 97 = 177670
        XCTAssertEqual(DocID.of(path: "  a \n", title: "x"), "2b606", "the path is trimmed")
        XCTAssertEqual(DocID.of(path: nil, title: " Notes "), DocID.of(path: "", title: "notes"), "title: lowercased and trimmed")
        XCTAssertNotEqual(DocID.of(path: "/tmp/a.md", title: "t"), DocID.of(path: "/tmp/b.md", title: "t"))
    }

    func testDocShowBecomesAShelfEntry() {
        let e = envelope(##"{"type":"doc_show","chat_id":"chat-123","title":"deck-notes.md","content":"# Raise\n\nSeed **now**.\n","format":"markdown","path":"/tmp/deck-notes.md","doc_id":"zzz","displayed_at":1765600000000}"##)
        let shown = DocID.doc(from: e)
        XCTAssertEqual(shown?.doc.id, DocID.of(path: "/tmp/deck-notes.md", title: "x"), "the id is computed here, not taken from the event")
        XCTAssertEqual(shown?.doc.chatId, "chat-123")
        XCTAssertEqual(shown?.doc.updatedAt, 1_765_600_000_000)
        XCTAssertEqual(shown?.content.format, "markdown")
        XCTAssertFalse(e.isReplay)
        XCTAssertTrue(envelope(#"{"type":"doc_show","chat_id":"c","title":"t","content":"x","_replay":true}"#).isReplay)
        XCTAssertNil(DocID.doc(from: envelope(#"{"type":"reply_final","chat_id":"c","text":"x"}"#)))
    }

    func testShelfDecodesOrdersAndEdits() throws {
        let json = #"{"version":7,"updatedAt":1,"by":"d","order":["b","a","gone"],"docs":{"a":{"id":"a","title":"A","format":"markdown","updatedAt":5},"b":{"id":"b","title":"B (live)","source":"capture","captureId":"cap_1","updatedAt":9},"c":{"id":"c","updatedAt":2}},"closed":[{"id":"z","title":"Z","format":"text","updatedAt":1,"closedAt":3}]}"#
        let shelf = try JSONDecoder().decode(Shelf.self, from: Data(json.utf8))
        XCTAssertEqual(shelf.open.map(\.id), ["b", "a", "c"])
        XCTAssertTrue(shelf.docs["b"]!.isMeeting && shelf.docs["b"]!.isLive)
        XCTAssertEqual(shelf.docs["c"]?.title, "Document")
        XCTAssertEqual(shelf.closed.first?.closedAt, 3)
        XCTAssertEqual(shelf.removing("b").open.map(\.id), ["a", "c"])
        XCTAssertEqual(shelf.adding(ShelfDoc(id: "c", title: "C", updatedAt: 10)).open.map(\.id), ["c", "b", "a"])
        XCTAssertEqual(shelf.removing("b").version, 7, "the version read is the version written against")
        XCTAssertNil(shelf.docs["a"]!.wire["closedAt"])
    }

    func testQuestionAndApprovalEnvelopes() {
        let q = AgentQuestion(envelope(#"{"type":"agent_question","chat_id":"c","question_id":"q1","kind":"clarify","question":"Which?","choices":["a","b"],"allow_free_text":true,"expires_at":1765600360000,"urgent":true}"#))
        XCTAssertEqual(q?.choices, ["a", "b"])
        XCTAssertEqual(q?.expires, Date(timeIntervalSince1970: 1_765_600_360))
        XCTAssertNil(AgentQuestion(envelope(#"{"type":"agent_question","chat_id":"c","question_id":"q2","question":"Wait","expires_at":null}"#))?.expires)

        let now = Date(timeIntervalSince1970: 1_765_600_000)
        let a = Approval(envelope(#"{"type":"notification","chat_id":"approval-chat","kind":"approval","urgent":true,"content":"⚠️ Hermes wants to run a command\n```\nrm -rf frames\n```\nWhy: recursive delete","command":"rm -rf frames","reason":"recursive delete","actions":[{"label":"Allow Once","choice":"once","style":"primary"}],"choices":["once","session","deny"],"smart_denied":false,"expires_at":1765600300000,"parley_id":"notif_1765600000000_abc123"}"#), now: now)
        XCTAssertEqual(a?.id, "notif_1765600000000_abc123")
        XCTAssertEqual(a?.shownCommand, "rm -rf frames")
        XCTAssertTrue(a!.isCurrent(now: now.addingTimeInterval(299)))
        XCTAssertFalse(a!.isCurrent(now: now.addingTimeInterval(301)))
        // The older, text-only form: the command is read out of the prompt.
        let old = Approval(id: "n", chatID: "c", text: "Run this?\n```\nls -la\n```\nReply /approve", created: now)
        XCTAssertEqual(old.shownCommand, "ls -la")
        XCTAssertTrue(old.isCurrent(now: now.addingTimeInterval(29 * 60)))
        XCTAssertFalse(old.isCurrent(now: now.addingTimeInterval(31 * 60)))
        XCTAssertNil(Approval(envelope(#"{"type":"notification","chat_id":"c","kind":"cron","content":"x","parley_id":"n"}"#)))
    }

    func testAnswersTypedInTheChatAreRecognised() {
        XCTAssertEqual(Approval.answer(in: "/approve"), .once)
        XCTAssertEqual(Approval.answer(in: " /Approve session "), .session)
        XCTAssertEqual(Approval.answer(in: "/approve always"), .session)
        XCTAssertEqual(Approval.answer(in: "/deny that"), .deny)
        XCTAssertNil(Approval.answer(in: "I approve"))
        XCTAssertEqual(Approval.Answer.session.resolution, "approved_session")
    }

    func testActivityRowsDecode() throws {
        let json = #"{"id":"notif_1","chatId":"c","kind":"approval","title":"Approval needed","body":"Run?","createdAt":1765600000.5,"urgent":true,"read":false,"messageId":null,"resolved":null}"#
        let item = try JSONDecoder().decode(ActivityItem.self, from: Data(json.utf8))
        XCTAssertTrue(item.isPendingApproval)
        XCTAssertEqual(item.created.timeIntervalSince1970, 1_765_600_000.5, accuracy: 0.01)
        let done = try JSONDecoder().decode(ActivityItem.self, from: Data(#"{"id":"n","chatId":null,"kind":"approval","createdAt":1765600000000,"resolved":"denied"}"#.utf8))
        XCTAssertFalse(done.isPendingApproval)
        XCTAssertEqual(done.created.timeIntervalSince1970, 1_765_600_000, accuracy: 1)
    }
}

final class CallLogicTests: XCTestCase {
    private func event(_ json: String) -> CallEvent { CallEvent.parse(Data(json.utf8)) }

    func testBridgeMessagesAreRead() {
        XCTAssertEqual(event(#"{"type":"transcript","text":"hello there","is_final":false,"role":"user"}"#), .userTranscript(text: "hello there", final: false))
        XCTAssertEqual(event(#"{"type":"transcript","text":"","is_final":true,"role":"user"}"#), .userTranscript(text: "", final: true))
        XCTAssertEqual(event(#"{"type":"transcript","text":"Sure.","is_final":false,"role":"assistant"}"#), .assistantSpeaking)
        XCTAssertEqual(event(#"{"type":"transcript","text":"","is_final":true,"role":"assistant"}"#), .assistantDone)
        XCTAssertEqual(event(#"{"type":"listening"}"#), .listening)
        XCTAssertEqual(event(#"{"type":"tts-playing","active":true}"#), .ttsPlaying(true))
        XCTAssertEqual(event(#"{"type":"speech-active","active":true}"#), .speechActive(true))
        XCTAssertEqual(event(#"{"type":"barge-vad","available":true}"#), .bargeVAD(available: true))
        XCTAssertEqual(event(#"{"type":"link-quality","state":"degraded","stalled_s":4}"#), .linkQuality(degraded: true))
        XCTAssertEqual(event(#"{"type":"link-quality","state":"ok"}"#), .linkQuality(degraded: false))
        XCTAssertEqual(event(#"{"type":"something-new"}"#), .unknown)
        XCTAssertEqual(event("not json"), .unknown)
    }

    func testDispatchCarriesTheTextAndAnID() throws {
        let object = try JSONSerialization.jsonObject(with: CallCommand.dispatch("turn the lights off", messageID: "umsg_1_a")) as? [String: String]
        XCTAssertEqual(object, ["type": "dispatch", "text": "turn the lights off", "user_message_id": "umsg_1_a"])
    }

    func testTheSendWordEndsTheTurnAndIsRemoved() {
        let now = Date()
        var turn = CallTurn()
        turn.hear("remind me to call", final: false, now: now)
        XCTAssertEqual(turn.shown, "remind me to call")
        XCTAssertNil(turn.endingWith(sendWord: "over"), "nothing final yet")
        turn.hear("Remind me to call Sam", final: true, now: now)
        turn.hear("", final: true, now: now)     // the transcriber's end-of-utterance marker
        XCTAssertNil(turn.endingWith(sendWord: "over"))
        turn.hear("at five. Over.", final: true, now: now)
        XCTAssertEqual(turn.endingWith(sendWord: "over"), "Remind me to call Sam at five.")
        XCTAssertEqual(turn.endingWith(sendWord: "OVER"), "Remind me to call Sam at five.")
        XCTAssertNil(turn.endingWith(sendWord: ""), "no send word set")
        // "over" inside a sentence, or as part of a word, does not end the turn.
        var other = CallTurn()
        other.hear("go over the plan with Rover", final: true, now: now)
        XCTAssertNil(other.endingWith(sendWord: "over"))
        // Still speaking after saying it: not the end.
        turn.hear("and also", final: false, now: now)
        XCTAssertNil(turn.endingWith(sendWord: "over"))
        // The word alone sends nothing useful.
        var bare = CallTurn()
        bare.hear("Over.", final: true, now: now)
        XCTAssertEqual(bare.endingWith(sendWord: "over"), "")
    }

    func testSilenceEndsTheTurnOnlyAfterSomethingWasSaid() {
        let start = Date()
        var turn = CallTurn()
        XCTAssertNil(turn.afterSilence(of: 3, now: start.addingTimeInterval(60)), "silence before any speech sends nothing")
        turn.hear("what's the weather", final: true, now: start)
        XCTAssertNil(turn.afterSilence(of: 3, now: start.addingTimeInterval(2)))
        XCTAssertEqual(turn.afterSilence(of: 3, now: start.addingTimeInterval(3.1)), "what's the weather")
        XCTAssertNil(turn.afterSilence(of: 0, now: start.addingTimeInterval(600)), "0 = never send on silence")
        turn.hear("in", final: false, now: start.addingTimeInterval(3))
        XCTAssertNil(turn.afterSilence(of: 3, now: start.addingTimeInterval(7)), "a phrase is still open")
        turn.clear()
        XCTAssertTrue(turn.isEmpty)
    }
}

final class ArtifactRowTests: XCTestCase {
    func testAnArtifactRowBecomesACardAndOtherNotificationsStayOut() throws {
        let json = ##"[{"id":1,"role":"user","content":"show me the plan","timestamp":100,"parley_id":"umsg_1"},{"id":101000,"role":"notification","kind":"artifact","content":"📄 **Plan**","timestamp":101,"parley_id":"art_abc","artifact":{"doc_id":"2b606","title":"Plan","format":"markdown","path":"/tmp/plan.md"}},{"id":102000,"role":"notification","kind":"cron","content":"ran","timestamp":102,"parley_id":"notif_1"},{"id":103000,"role":"notification","kind":"artifact","content":"📄 **Standup (live)**","timestamp":103,"parley_id":"art_m","artifact":{"doc_id":"9","title":"Standup","format":"markdown","source":"capture","capture_id":"cap_1","live":true}},{"id":2,"role":"assistant","content":"Here it is.","timestamp":104,"parley_id":"msg_2"}]"##
        let rows = try JSONDecoder().decode([MessageRow].self, from: Data(json.utf8))
        let items = TranscriptItem.fold(rows)
        XCTAssertEqual(items.count, 4, "user, card, meeting card, reply; the cron notification is not a transcript item")
        guard case .artifact(let id, let key, let artifact, _) = items[1] else { return XCTFail("expected a card") }
        XCTAssertEqual(id, 101000)
        XCTAssertEqual(key, "art_abc")
        XCTAssertEqual(artifact.docID, "2b606")
        XCTAssertFalse(artifact.isMeeting)
        guard case .artifact(_, _, let meeting, _) = items[2] else { return XCTFail("expected a meeting card") }
        XCTAssertTrue(meeting.isMeeting && meeting.live)
        let doc = meeting.shelfDoc(chat: "parley:x", date: nil)
        XCTAssertEqual(doc.captureId, "cap_1")
        XCTAssertEqual(doc.chatId, "parley:x")
    }
}

final class RecordingOverlayTests: XCTestCase {
    func testAMeetingShowsItsLineAndCardAtOnceAndStepsAsideForTheServersCard() {
        let overlay = TranscriptItem.recordingOverlay(items: [], captureID: "cap_1", title: "Meeting 2026-12-14")
        XCTAssertEqual(overlay.count, 2)
        guard case .note(_, let text) = overlay[0], case .artifact(_, _, let card, _) = overlay[1] else { return XCTFail("a line, then the card") }
        XCTAssertTrue(text.contains("messaging the agent"))
        XCTAssertTrue(card.live && card.isMeeting)
        XCTAssertEqual(card.captureID, "cap_1")
        XCTAssertNotEqual(overlay[0].id, overlay[1].id)
        // Once the server's card for this recording is in the chat, nothing is added.
        let served: [TranscriptItem] = [.artifact(id: 5, key: "art_x", artifact: card, date: nil)]
        XCTAssertTrue(TranscriptItem.recordingOverlay(items: served, captureID: "cap_1", title: "t").isEmpty)
        XCTAssertTrue(TranscriptItem.recordingOverlay(items: [], captureID: nil, title: "t").isEmpty, "no recording, no overlay")
    }
}

final class ComposerMarkdownTests: XCTestCase {
    func testQuoteBlock() {
        XCTAssertEqual(ComposerMarkdown.quote("first line\nsecond\n"), "> first line\n> second\n\n")
    }

    func testListsContinueCountAndEnd() {
        XCTAssertEqual(ComposerMarkdown.continueList(old: "intro\n- one", new: "intro\n- one\n"), "intro\n- one\n- ")
        XCTAssertEqual(ComposerMarkdown.continueList(old: "  9. ninth", new: "  9. ninth\n"), "  9. ninth\n  10. ")
        XCTAssertNil(ComposerMarkdown.continueList(old: "> said", new: "> said\n"), "a quote line does not continue: the next line is the reply")
        XCTAssertEqual(ComposerMarkdown.continueList(old: "a\n- one\n- ", new: "a\n- one\n- \n"), "a\n- one\n", "an empty item ends the list")
        XCTAssertNil(ComposerMarkdown.continueList(old: "plain", new: "plain\n"))
        XCTAssertNil(ComposerMarkdown.continueList(old: "- one", new: "- onex"), "not a newline")
        XCTAssertNil(ComposerMarkdown.continueList(old: "- one", new: "- o\nne"), "newline not at the end")
    }
}

final class TranscriptSeekTests: XCTestCase {
    func testTimestampsBecomeSeekLinks() {
        XCTAssertEqual(TranscriptSeek.linkify("**[+1:05]** hello"), "**[+1:05](parley-seek://65)** hello")
        XCTAssertEqual(TranscriptSeek.linkify("**Speaker 1** [12:34]: hi"), "**Speaker 1** [12:34](parley-seek://754): hi")
        XCTAssertEqual(TranscriptSeek.linkify("[1:02:03] long"), "[1:02:03](parley-seek://3723) long")
        XCTAssertEqual(TranscriptSeek.linkify("a [real link](https://x.y) and [3:00](parley-seek://180)"), "a [real link](https://x.y) and [3:00](parley-seek://180)", "existing links untouched")
        XCTAssertEqual(TranscriptSeek.linkify("no times here"), "no times here")
    }
}

final class UnmatchedTwinTests: XCTestCase {
    func testAReplyReadBeforeTheServerMatchedItsTwoCopiesShowsOnce() throws {
        // The rows the server returned for the approval test chat in the 10-40 s before linking.
        let json = ##"[{"id":253915,"role":"assistant","content":"✅ Approval received, and the harmless test completed.","timestamp":1797289730},{"id":1797289730183,"role":"assistant","content":"✅ Approval received, and the harmless test completed.","timestamp":1797289730,"parley_id":"msg_1369c6b27a5d798a5294"}]"##
        let rows = try JSONDecoder().decode([MessageRow].self, from: Data(json.utf8))
        let kept = TranscriptMerge.dropTwins(rows)
        XCTAssertEqual(kept.count, 1)
        XCTAssertEqual(kept.first?.parleyID, "msg_1369c6b27a5d798a5294", "the copy with the message's name is kept")
        // After the server matched them, it returns one stored row with the name: nothing to drop.
        let matched = try JSONDecoder().decode([MessageRow].self, from: Data(##"[{"id":253915,"role":"assistant","content":"x","timestamp":1,"parley_id":"msg_1"}]"##.utf8))
        XCTAssertEqual(TranscriptMerge.dropTwins(matched).count, 1)
    }
}

final class InlineApprovalFoldTests: XCTestCase {
    func testAnApprovalRowBecomesItsOwnItem() throws {
        let json = ##"[{"id":1,"role":"user","content":"try it","parley_id":"umsg_1","timestamp":1},{"id":2,"role":"assistant","kind":"approval","content":"⚠️ Hermes wants to run a command\n\n```\nrm -rf x\n```","parley_id":"notif_1","timestamp":2},{"id":3,"role":"assistant","content":"Done.","parley_id":"msg_3","timestamp":3}]"##
        let items = TranscriptItem.fold(try JSONDecoder().decode([MessageRow].self, from: Data(json.utf8)))
        XCTAssertEqual(items.count, 3)
        guard case .approval(let id, let key, let text, _) = items[1] else { return XCTFail("approval item expected") }
        XCTAssertEqual(id, 2); XCTAssertEqual(key, "notif_1"); XCTAssertTrue(text.contains("rm -rf x"))
    }
}

final class ParleyOriginTests: XCTestCase {
    func testAParleyTurnIsANoteNotTheUsersBubble() throws {
        let json = ##"[{"id":1,"role":"user","content":"mine","parley_id":"umsg_1"},{"id":2,"role":"user","content":"📼 Recording \"M\" finished","parley_id":"umsg_2","origin":"parley"},{"id":3,"role":"assistant","content":"Summary.","parley_id":"msg_3"}]"##
        let items = TranscriptItem.fold(try JSONDecoder().decode([MessageRow].self, from: Data(json.utf8)))
        XCTAssertEqual(items.count, 3)
        guard case .user = items[0], case .parleyNote(2, let text, _, _) = items[1], case .assistant = items[2] else { return XCTFail("\(items)") }
        XCTAssertTrue(text.hasPrefix("📼"))
    }
}

final class HermesEventTests: XCTestCase {
    func testAHermesEventIsANoteWithHermesLabel() throws {
        let json = ##"[{"id":5,"role":"user","content":"[ASYNC DELEGATION BATCH COMPLETE — d1]\nDone.","origin":"hermes","display_text":"3 background tasks finished"}]"##
        let items = TranscriptItem.fold(try JSONDecoder().decode([MessageRow].self, from: Data(json.utf8)))
        guard case .parleyNote(5, _, let label, _) = items.first else { return XCTFail("\(items)") }
        XCTAssertEqual(label, "3 background tasks finished")
    }
}

final class HealthTests: XCTestCase {
    /// The server's real /health payload (trimmed): system checks and integrations with their actions, links and
    /// run state decode, and a report splits into status lines for the detail screen.
    func testHealthPayloadDecodesWithActionsAndLines() throws {
        let url = try XCTUnwrap(Bundle.module.url(forResource: "health", withExtension: "json", subdirectory: "Fixtures"))
        struct List: Decodable { let data: [HealthItem] }
        let items = try JSONDecoder().decode(List.self, from: Data(contentsOf: url)).data
        let hermes = try XCTUnwrap(items.first { $0.id == "hermes" })
        XCTAssertNil(hermes.integration)
        XCTAssertEqual(hermes.canRun, true)
        XCTAssertNotNil(hermes.lastRunAt)
        XCTAssertTrue(hermes.lines.contains { $0.status == "WARN" })
        XCTAssertTrue(hermes.lines.contains { $0.status == "OK" })
        let attio = try XCTUnwrap(items.first { $0.id == "int-mcp-attio" })
        XCTAssertEqual(attio.integration?.actions?.first?.flow, "oauth")
        let notion = try XCTUnwrap(items.first { $0.id == "int-skill-notion" })
        XCTAssertEqual(notion.integration?.docsURL, "https://developers.notion.com")
    }
}

final class SettingsPayloadTests: XCTestCase {
    func testMemoryFileAndSkillFileDecode() throws {
        let memory = #"{"object":"agent_file","kind":"memory","id":"user","name":"USER.md","label":"About you","exists":true,"editable":true,"size":1378,"modified_at":1796753817.06,"char_count":1368,"char_limit":1375,"path":"~/.hermes/memories/USER.md","content":"a\n§\nb","hash":"abc"}"#
        let m = try JSONDecoder().decode(AgentFile.self, from: Data(memory.utf8))
        XCTAssertEqual(m.title, "About you")
        XCTAssertEqual(m.charLimit, 1375)
        XCTAssertEqual(m.hash, "abc")
        let skill = #"{"object":"agent_file","kind":"skill","id":"notion","name":"notion","source":"bundled","editable":false,"read_only_reason":"Ships with hermes.","content":"---\nname: notion\n---\nBody","hash":"h"}"#
        let s = try JSONDecoder().decode(AgentFile.self, from: Data(skill.utf8))
        XCTAssertEqual(s.editable, false)
        XCTAssertEqual(s.readOnlyReason, "Ships with hermes.")
    }

    /// hermes counts memory entry by entry, joined by "\n§\n", with padding around entries dropped.
    func testMemoryBudgetCountsLikeHermes() {
        XCTAssertEqual(AgentFile.memoryChars("one\n§\ntwo"), "one\n§\ntwo".count)
        XCTAssertEqual(AgentFile.memoryChars("  one  \n§\n\n§\ntwo\n"), "one\n§\ntwo".count)
    }

    func testStoragePolicyAndJobOptionsDecode() throws {
        let storage = #"{"dataHome":"/x","categories":{"capture_audio":{"bytes":10,"files":2,"oldest":1783529589470.6,"items":1}},"totalBytes":10,"sweepableBytes":10,"disk":{"free":5,"size":20},"policy":{"captureAudioTtlDays":365,"uploadsTtlDays":30,"maxTotalMb":20000,"autoSweep":true},"lastSweep":{"ranAt":1797278902246,"bytesFreed":0,"errors":[]},"due":{"captures":0,"uploads":0,"bytes":0}}"#
        let r = try JSONDecoder().decode(StorageReport.self, from: Data(storage.utf8))
        XCTAssertEqual(r.policy?.uploadsTtlDays, 30)
        XCTAssertEqual(r.policy?.autoSweep, true)
        XCTAssertEqual(r.categories["capture_audio"]?.oldest ?? 0, 1783529589470.6, accuracy: 0.1)
        let jobs = #"{"object":"list","data":[],"options":{"deliver":[{"value":"origin","label":"Origin chat","group":"Routing"}],"model":[{"value":"","label":"Follow default","group":"Default"}]},"default_model":"m"}"#
        let list = try JSONDecoder().decode(JobList.self, from: Data(jobs.utf8))
        XCTAssertEqual(list.options?.deliver?.first?.value, "origin")
        XCTAssertEqual(list.defaultModel, "m")
    }
}

final class InlineQuoteTests: XCTestCase {
    /// 2026-12-15: quotes go back inline, where the caret is, so quote / reply / quote / reply keeps its order.
    func testQuotesInterleaveWithReplies() {
        var r = ComposerMarkdown.insertQuote("first point", into: "", at: 0)
        XCTAssertEqual(r.text, "> first point\n\n")
        XCTAssertEqual(r.caret, ("> first point\n\n" as NSString).length)
        var text = r.text + "my reply"
        r = ComposerMarkdown.insertQuote("second\npoint", into: text, at: (text as NSString).length)
        XCTAssertEqual(r.text, "> first point\n\nmy reply\n\n> second\n> point\n\n")
        text = r.text + "another reply"
        XCTAssertEqual(text, "> first point\n\nmy reply\n\n> second\n> point\n\nanother reply")
    }

    func testQuoteInsertedMidTextKeepsWhatFollows() {
        let text = "intro\nmore text"
        let r = ComposerMarkdown.insertQuote("q", into: text, at: 5)   // after "intro", before "\nmore"
        XCTAssertEqual(r.text, "intro\n\n> q\n\nmore text")
        XCTAssertEqual((r.text as NSString).substring(from: r.caret), "more text")
    }
}

final class DictationInsertTests: XCTestCase {
    /// 2026-12-17: dictation lands at the caret so typing and dictating interleave.
    func testDictationGoesWhereTheCaretWas() {
        let text = "Call Bob about. Then email"
        let at = ("Call Bob about" as NSString).length
        let r = ComposerMarkdown.insertDictation("the invoice", into: text, at: at)
        XCTAssertEqual(r.text, "Call Bob about the invoice. Then email")
        XCTAssertEqual((r.text as NSString).substring(to: r.caret), "Call Bob about the invoice")
        let mid = ComposerMarkdown.insertDictation("quickly", into: "go now", at: 3)   // before "now"
        XCTAssertEqual(mid.text, "go quickly now")
    }

    /// regression case, and the rules the web composer shares (dictationSplice.test.ts).
    func testDictationIsFittedToWhereItLands() {
        let text = "Can you add a section about where we landed"
        let at = ("Can you add a section" as NSString).length
        XCTAssertEqual(ComposerMarkdown.insertDictation("At the bottom.", into: text, at: at).text,
                       "Can you add a section at the bottom about where we landed")
        XCTAssertEqual(ComposerMarkdown.insertDictation("Another point.", into: "Done with that. Next thing.", at: 16).text,
                       "Done with that. Another point. Next thing.")
        XCTAssertEqual(ComposerMarkdown.insertDictation("A test.", into: "We should add, then ship", at: 13).text,
                       "We should add a test, then ship")
        let vocab: Set<String> = ["Atlas", "Raspberry Pi"]
        for (said, kept) in [("I think so.", "I think so"), ("MRI results.", "MRI results"), ("iPhone app.", "iPhone app"),
                             ("Atlas said.", "Atlas said"), ("Raspberry Pi board.", "Raspberry Pi board"), ("The plan.", "the plan")] {
            XCTAssertEqual(ComposerMarkdown.fitDictation(said, before: "see ", after: " more", vocabulary: vocab), kept)
        }
    }

    func testAtTheEndOrWithNoCaretItAppendsAsBefore() {
        XCTAssertEqual(ComposerMarkdown.insertDictation("more", into: "some text  ", at: nil).text, "some text more")
        XCTAssertEqual(ComposerMarkdown.insertDictation("more", into: "some text", at: 9).text, "some text more")
        XCTAssertEqual(ComposerMarkdown.insertDictation("first", into: "", at: 0).text, "first")
    }
}

final class LiveSpliceTests: XCTestCase {
    /// Live dictation draws the phrase in progress at the range spliceDictation reports, and replaces it as the
    /// phrase changes; the range must cover exactly the fitted words.
    func testTheWordsRangeCoversTheFittedWords() {
        let base = "Can you add a section about where we landed"
        let at = ("Can you add a section" as NSString).length
        let r = ComposerMarkdown.spliceDictation("At the bottom.", into: base, at: at)
        XCTAssertEqual((r.text as NSString).substring(with: r.words), "at the bottom")
        XCTAssertEqual(r.text, "Can you add a section at the bottom about where we landed")
        let end = ComposerMarkdown.spliceDictation("Next bit.", into: "First part.  ", at: nil)
        XCTAssertEqual(end.text, "First part. Next bit.")
        XCTAssertEqual((end.text as NSString).substring(with: end.words), "Next bit.")
        let empty = ComposerMarkdown.spliceDictation("Hello there.", into: "", at: nil)
        XCTAssertEqual(empty.words, NSRange(location: 0, length: 12))
    }
}

final class PauseStopTests: XCTestCase {
    /// 2026-12-17: a full stop a >1 s pause put mid-thought, at the join of two dictated phrases.
    func testAFullStopFromAPauseIsRecognised() {
        XCTAssertTrue(ComposerMarkdown.pauseStop(before: "send it back to.", next: "Alex"))          // ends on "to"
        XCTAssertTrue(ComposerMarkdown.pauseStop(before: "I called him. ", next: "And he said"))    // continuation
        XCTAssertTrue(ComposerMarkdown.pauseStop(before: "the plan that we.", next: "Agreed"))
        XCTAssertFalse(ComposerMarkdown.pauseStop(before: "That's done.", next: "Next thing"))
        XCTAssertFalse(ComposerMarkdown.pauseStop(before: "Is it to?", next: "and then"))           // only "."
        XCTAssertFalse(ComposerMarkdown.pauseStop(before: "Wait for it...", next: "and"))
    }
}
