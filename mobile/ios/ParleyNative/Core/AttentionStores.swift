import Foundation
import Observation

/// Questions and approvals the agent is waiting on, from every chat. Fed by the live stream; approvals are also
/// read back from the activity record, so one raised while the app was closed is still found.
@MainActor @Observable
final class AttentionCenter {
    private(set) var questions: [AgentQuestion] = []
    private(set) var approvals: [Approval] = []
    private(set) var notice: String?
    /// Ids already answered or dismissed here, so a replayed copy does not come back.
    private var done: Set<String> = []

    var count: Int { questions.count + approvals.count }

    /// Chats (bare ids, without "parley:") whose agent is waiting on an answer.
    var waitingChats: Set<String> { Set(approvals.map { Self.bare($0.chatID) } + questions.map { Self.bare($0.chatID) }) }

    /// The pending approval with this id (a transcript row's parley_id), if it is still waiting.
    func approval(id: String) -> Approval? { approvals.first { $0.id == id } }

    static func bare(_ chat: String) -> String { chat.hasPrefix("parley:") ? String(chat.dropFirst(7)) : chat }

    func receive(_ event: LiveEvent, api: ParleyAPI, now: Date = Date()) {
        guard case .envelope(let envelope) = event else {
            Task { await recover(api: api) }
            return
        }
        prune(now: now)
        if let question = AgentQuestion(envelope) {
            guard !done.contains(question.id), !questions.contains(where: { $0.id == question.id }) else { return }
            if let expires = question.expires, expires <= now { return }
            questions.append(question)
        } else if let approval = Approval(envelope, now: now) {
            guard !done.contains(approval.id), !approvals.contains(where: { $0.id == approval.id }), approval.isCurrent(now: now) else { return }
            approvals.append(approval)
            if !envelope.isReplay { Task { await api.recordApproval(approval) } }
        } else if envelope.type == "user_message", let chat = envelope.chatID, let answer = Approval.answer(in: envelope.text ?? "") {
            // Answered by a message, on this device or another: every open approval of that chat is settled.
            settle(chat: chat, resolution: answer.resolution, api: api)
        } else if envelope.type == "turn_end", !envelope.isReplay, let chat = envelope.chatID {
            // The turn that was blocked is over, so nothing is waiting on an answer any more. (The end of the
            // turn is used rather than "a reply arrived": progress notes arrive as replies while it is blocked.)
            settle(chat: chat, resolution: "dismissed", api: api)
        } else if envelope.type == "activity_changed", envelope.string("cause") == "resolve", let id = envelope.string("item_id") {
            approvals.removeAll { $0.id == id }
        }
    }

    /// Approvals still open on the server (raised while this app was not listening).
    func recover(api: ParleyAPI, now: Date = Date()) async {
        guard let items = try? await api.activity() else { return }
        for item in items where item.isPendingApproval {
            guard let chat = item.chatId, !done.contains(item.id), !approvals.contains(where: { $0.id == item.id }) else { continue }
            let approval = Approval(id: item.id, chatID: chat, text: item.body, created: item.created)
            if approval.isCurrent(now: now) { approvals.append(approval) } else { await api.resolveActivity(item.id, resolution: "stale") }
        }
        // Anything shown here that the server now records as settled (answered on another device) goes.
        let settledElsewhere = Set(items.filter { $0.kind == "approval" && $0.resolved != nil }.map(\.id))
        approvals.removeAll { settledElsewhere.contains($0.id) }
    }

    func answer(_ approval: Approval, _ answer: Approval.Answer, api: ParleyAPI) async {
        do {
            try await api.send(chat: approval.chatID, text: answer.rawValue, messageID: TranscriptStore.mintMessageID())
            settle(chat: approval.chatID, resolution: answer.resolution, api: api)
            notice = nil
        } catch {
            notice = "Couldn't send your answer: \(error.localizedDescription)"
        }
    }

    func answer(_ question: AgentQuestion, with response: String, api: ParleyAPI) async {
        let text = response.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        if question.kind == "approval" {
            // Approval questions are answered in the chat, as on the web.
            do { try await api.send(chat: question.chatID, text: text, messageID: TranscriptStore.mintMessageID()) } catch {
                notice = "Couldn't send your answer: \(error.localizedDescription)"
                return
            }
        } else if await !api.answerQuestion(question.id, response: text) {
            notice = "That question had already been answered or had timed out."
        }
        dismiss(question)
    }

    func dismiss(_ question: AgentQuestion) {
        done.insert(question.id)
        questions.removeAll { $0.id == question.id }
    }

    func clearNotice() { notice = nil }

    private func settle(chat: String, resolution: String, api: ParleyAPI) {
        let settled = approvals.filter { $0.chatID == chat }
        guard !settled.isEmpty else { return }
        approvals.removeAll { $0.chatID == chat }
        for approval in settled {
            done.insert(approval.id)
            Task { await api.resolveActivity(approval.id, resolution: resolution) }
        }
    }

    /// Drop what has expired.
    func prune(now: Date = Date()) {
        questions.removeAll { $0.expires.map { $0 <= now } ?? false }
        approvals.removeAll { !$0.isCurrent(now: now) }
    }
}

/// The shared document shelf, and the text of each document once read.
@MainActor @Observable
final class DocShelfStore {
    private(set) var shelf = Shelf()
    // A chat card may have a synthetic document ID. Follow its capture across
    // the first push, speaker corrections, shelf closure and final rename.
    private(set) var meetingDocs: [String: ShelfDoc] = [:]
    private(set) var streamGap = 0

    func transcript(_ id: String) -> DocContent? {
        meetingDocs[id].flatMap { contents[$0.id] }
    }

    private(set) var contents: [String: DocContent] = [:]
    /// A document the agent has just shown, offered as a banner until opened or dismissed.
    private(set) var fresh: ShelfDoc?
    private(set) var loaded = false
    private let device: String

    init(device: String) { self.device = device }

    func refresh(api: ParleyAPI) async {
        if let next = try? await api.docShelf() { shelf = next }
        loaded = true
    }

    func receive(_ event: LiveEvent, api: ParleyAPI) {
        guard case .envelope(let envelope) = event else {
            streamGap += 1
            Task { await refresh(api: api) }
            return
        }
        if envelope.type == "capture_changed", !envelope.isReplay,
           envelope.string("kind") == "discarded", let id = envelope.capture?["id"]?.string {
            discardMeeting(id)
        } else if envelope.type == "doc_shelf_changed" {
            if envelope.string("by") != device { Task { await refresh(api: api) } }
        } else if let shown = DocID.doc(from: envelope) {
            guard !shown.doc.isCall else { return }
            if let id = shown.doc.captureId {
                if let current = meetingDocs[id], current.updatedAt > shown.doc.updatedAt { return }
                meetingDocs[id] = shown.doc
            }
            contents[shown.doc.id] = shown.content
            // A replay only brings the text up to date; a document shown just now goes on the shelf and is offered.
            guard !envelope.isReplay else { return }
            // The rolling transcript of a meeting in progress is re-sent every few seconds: once it is on the shelf
            // there is nothing more to file or announce.
            let known = shelf.docs[shown.doc.id]
            if known != nil && shown.doc.isMeeting && known?.title == shown.doc.title { return }
            if !shown.doc.isLive { fresh = shown.doc }
            Task { await write(shelf.adding(shown.doc), api: api) }
        }
    }

    func discardMeeting(_ id: String) {
        if fresh?.captureId == id { fresh = nil }
        if let doc = meetingDocs.removeValue(forKey: id) { contents[doc.id] = nil }
        for doc in shelf.open where doc.captureId == id {
            contents[doc.id] = nil
            shelf = shelf.removing(doc.id)
        }
        shelf.closed.removeAll { $0.captureId == id }
    }

    func dismissFresh() { fresh = nil }

    func content(for doc: ShelfDoc, api: ParleyAPI) async -> DocContent? {
        guard !doc.isCall else { return nil }
        if let known = contents[doc.id] { return known }
        let fetched = await api.docContent(doc)
        if let newer = contents[doc.id] { return newer }
        if let fetched { contents[doc.id] = fetched }
        return fetched
    }

    /// Take a document off the shelf, everywhere. It moves to "Recently closed".
    func close(_ doc: ShelfDoc, api: ParleyAPI) async {
        if fresh?.id == doc.id { fresh = nil }
        await write(shelf.removing(doc.id), api: api)
    }

    func reopen(_ doc: ShelfDoc, api: ParleyAPI) async {
        var back = doc
        back.closedAt = nil
        back.updatedAt = Date().timeIntervalSince1970 * 1000
        await write(shelf.adding(back), api: api)
    }

    private func write(_ next: Shelf, api: ParleyAPI) async {
        let before = shelf
        shelf = next
        do { shelf = try await api.putShelf(next, device: device) } catch { shelf = before }
    }
}
