import SwiftUI

/// The bar that appears, wherever you are in the app, when the agent is waiting on you: an approval or a question.
struct AttentionBar: View {
    let center: AttentionCenter
    let api: ParleyAPI
    let chatTitle: (String) -> String
    let open: () -> Void
    @State private var busy = false

    var body: some View {
        if center.count > 0 {
            HStack(spacing: Theme.Space.sm) {
                // The text opens the full review (all pending items, "allow for this chat", the full command).
                Button(action: open) {
                    HStack(spacing: Theme.Space.sm) {
                        Image(systemName: center.approvals.isEmpty ? "questionmark.bubble.fill" : "exclamationmark.shield.fill")
                            .foregroundStyle(Color.orange)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(headline).font(Theme.Fonts.small.weight(.semibold)).foregroundStyle(Theme.Colors.text)
                            Text(detail).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(1)
                        }
                        Spacer(minLength: 0)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                // One approval waiting: answer it right here.
                if center.count == 1, let approval = center.approvals.first {
                    Button { answer(approval, .deny) } label: {
                        Text("Deny").font(Theme.Fonts.small.weight(.semibold)).foregroundStyle(Theme.Colors.danger)
                            .padding(.horizontal, Theme.Space.md).frame(height: 34)
                            .background(Theme.Colors.bg, in: Capsule())
                    }
                    Button { answer(approval, .once) } label: {
                        Text("Allow").font(Theme.Fonts.small.weight(.semibold)).foregroundStyle(Theme.Colors.onAccent)
                            .padding(.horizontal, Theme.Space.md).frame(height: 34)
                            .background(Theme.Colors.accent, in: Capsule())
                    }
                } else {
                    Button("Review", action: open).font(Theme.Fonts.small.weight(.semibold)).foregroundStyle(Theme.Colors.accent)
                }
            }
            .buttonStyle(.plain)
            .disabled(busy)
            .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.md)
            .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
            .padding(.horizontal, Theme.Space.md).padding(.bottom, Theme.Space.xs)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }

    private func answer(_ approval: Approval, _ choice: Approval.Answer) {
        busy = true
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        Task { await center.answer(approval, choice, api: api); busy = false }
    }

    private var headline: String {
        if center.count > 1 { return "\(center.count) things need your answer" }
        return center.approvals.isEmpty ? "A question for you" : "Approval needed"
    }

    private var detail: String {
        if let approval = center.approvals.first { return approval.shownCommand ?? chatTitle(approval.chatID) }
        return center.questions.first?.question ?? ""
    }
}

/// Everything waiting on an answer, one card each.
struct AttentionSheet: View {
    let center: AttentionCenter
    let api: ParleyAPI
    let chatTitle: (String) -> String
    let openChat: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: Theme.Space.lg) {
                    if let notice = center.notice {
                        Text(notice).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    ForEach(center.approvals) { approval in
                        ApprovalCard(approval: approval, chat: chatTitle(approval.chatID), openChat: { openChat(approval.chatID) }) { answer in
                            await center.answer(approval, answer, api: api)
                        }
                    }
                    ForEach(center.questions) { question in
                        QuestionCard(question: question, chat: chatTitle(question.chatID), openChat: { openChat(question.chatID) },
                                     dismiss: { center.dismiss(question) }) { response in
                            await center.answer(question, with: response, api: api)
                        }
                    }
                }
                .padding(Theme.Space.lg)
            }
            .background(Theme.Colors.bg)
            .navigationTitle("Waiting on you")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .tint(Theme.Colors.accent)
        .presentationDetents([.medium, .large])
        .onChange(of: center.count) { _, count in if count == 0 && center.notice == nil { dismiss() } }
        .onDisappear { center.clearNotice() }
    }
}

/// Time left to answer, counting down.
private struct Countdown: View {
    let until: Date

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let left = max(0, Int(until.timeIntervalSince(context.date)))
            Text(left > 0 ? "\(left / 60):\(String(format: "%02d", left % 60)) left" : "Timed out")
                .font(Theme.Fonts.caption.monospacedDigit()).foregroundStyle(left < 60 ? Theme.Colors.danger : Theme.Colors.textSecondary)
        }
    }
}

private struct CardHeader: View {
    let symbol: String
    let title: String
    let chat: String
    let expires: Date?
    let openChat: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            Label(title, systemImage: symbol).font(Theme.Fonts.small.weight(.semibold))
            Spacer()
            if let expires { Countdown(until: expires) }
        }
        Button(action: openChat) {
            HStack(spacing: 3) { Text(chat).lineLimit(1); Image(systemName: "chevron.right").imageScale(.small) }
                .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
        }
        .buttonStyle(.plain)
    }
}

private struct ApprovalCard: View {
    let approval: Approval
    let chat: String
    let openChat: () -> Void
    let answer: (Approval.Answer) async -> Void
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            CardHeader(symbol: "exclamationmark.shield", title: "The agent wants to run a command", chat: chat, expires: approval.expires, openChat: openChat)
            if let command = approval.shownCommand {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(command).font(.system(.footnote, design: .monospaced)).textSelection(.enabled).padding(Theme.Space.md)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.Colors.bg, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
                if let reason = approval.reason, !reason.isEmpty {
                    Text("Flagged because: \(reason)").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                }
            } else {
                Text(approval.text).font(Theme.Fonts.small).textSelection(.enabled)
            }
            VStack(spacing: Theme.Space.sm) {
                Button { send(.once) } label: { Text("Allow once").frame(maxWidth: .infinity) }.buttonStyle(.borderedProminent)
                HStack(spacing: Theme.Space.sm) {
                    Button { send(.session) } label: { Text("Allow for this chat").frame(maxWidth: .infinity) }
                    Button(role: .destructive) { send(.deny) } label: { Text("Deny").frame(maxWidth: .infinity) }
                }
                .buttonStyle(.bordered)
            }
            .disabled(busy)
            Text("If you don't answer, it will not run.").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
        }
        .padding(Theme.Space.lg)
        .background(Theme.Colors.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.bubble))
    }

    private func send(_ choice: Approval.Answer) {
        busy = true
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        Task { await answer(choice); busy = false }
    }
}

private struct QuestionCard: View {
    let question: AgentQuestion
    let chat: String
    let openChat: () -> Void
    let dismiss: () -> Void
    let answer: (String) async -> Void
    @State private var text = ""
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: Theme.Space.md) {
            CardHeader(symbol: "questionmark.bubble", title: "A question", chat: chat, expires: question.expires, openChat: openChat)
            Text(question.question).font(Theme.Fonts.body).textSelection(.enabled)
            ForEach(question.choices, id: \.self) { choice in
                Button { send(choice) } label: { Text(choice).frame(maxWidth: .infinity) }.buttonStyle(.bordered)
            }
            if question.allowFreeText && question.kind != "approval" {
                HStack(alignment: .bottom) {
                    TextField("Your answer", text: $text, axis: .vertical).lineLimit(1...5)
                        .padding(.horizontal, Theme.Space.md).padding(.vertical, Theme.Space.sm)
                        .background(Theme.Colors.bg, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
                    Button { send(text) } label: { Image(systemName: "arrow.up.circle.fill").font(.title2) }
                        .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            Button("Not now", action: dismiss).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).buttonStyle(.plain)
        }
        .disabled(busy)
        .padding(Theme.Space.lg)
        .background(Theme.Colors.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.bubble))
    }

    private func send(_ response: String) {
        busy = true
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        Task { await answer(response); busy = false }
    }
}

/// What has happened lately across every chat: replies, scheduled runs, approvals and how they ended.
struct ActivityScreen: View {
    let api: ParleyAPI
    let chatTitle: (String) -> String
    var attention: AttentionCenter? = nil
    let openChat: (String, String) -> Void
    @State private var items: [ActivityItem] = []
    @State private var loaded = false

    var body: some View {
        List {
            if !loaded { ProgressView().frame(maxWidth: .infinity).listRowBackground(Color.clear) }
            if loaded && items.isEmpty { ContentUnavailableView("Nothing yet", systemImage: "bell").listRowBackground(Color.clear) }
            ForEach(DateBuckets.group(items, by: { $0.created }), id: \.title) { group in
                Section(group.title) {
                    ForEach(group.items) { item in
                        Button {
                            if let chat = item.chatId { openChat(chat, chatTitle(chat)) }
                        } label: {
                            HStack(alignment: .top, spacing: Theme.Space.md) {
                                Image(systemName: symbol(item)).foregroundStyle(item.isPendingApproval ? Color.orange : Theme.Colors.textSecondary).frame(width: 22)
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack {
                                        Text(item.chatId.map(chatTitle) ?? item.title).font(Theme.Fonts.small.weight(item.read ? .regular : .semibold)).lineLimit(1)
                                        Spacer()
                                        Text(ChatSection.shortAge(item.created, now: Date())).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                                    }
                                    Text(item.body).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(2)
                                    if item.kind == "approval" {
                                        Text(outcome(item)).font(Theme.Fonts.caption.weight(.semibold))
                                            .foregroundStyle(item.isPendingApproval ? Color.orange : Theme.Colors.textSecondary)
                                        // Missed it? Answer it from here.
                                        if item.isPendingApproval, let attention, let chat = item.chatId {
                                            let approval = attention.approvals.first { $0.id == item.id }
                                                ?? Approval(id: item.id, chatID: chat, text: item.body, created: item.created)
                                            HStack(spacing: Theme.Space.sm) {
                                                Button("Allow once") { answer(approval, .once, attention) }.buttonStyle(.borderedProminent)
                                                Button("For this chat") { answer(approval, .session, attention) }.buttonStyle(.bordered)
                                                Button("Deny", role: .destructive) { answer(approval, .deny, attention) }.buttonStyle(.bordered)
                                            }
                                            .controlSize(.small)
                                            .padding(.top, 2)
                                        }
                                    }
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.Colors.bg)
        .navigationTitle("Activity")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        if let fresh = try? await api.activity(limit: 200) { items = fresh.sorted { $0.created > $1.created } }
        loaded = true
    }

    private func answer(_ approval: Approval, _ choice: Approval.Answer, _ attention: AttentionCenter) {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        Task {
            await attention.answer(approval, choice, api: api)
            await load()
        }
    }

    private func symbol(_ item: ActivityItem) -> String {
        switch item.kind {
        case "approval": return "exclamationmark.shield"
        case "cron": return "clock.arrow.2.circlepath"
        case "agent_reply": return "bubble.left"
        default: return "bell"
        }
    }

    private func outcome(_ item: ActivityItem) -> String {
        switch item.resolved {
        case nil: return "Waiting for your answer"
        case "approved": return "Allowed once"
        case "approved_session": return "Allowed for the chat"
        case "denied": return "Denied"
        case "stale": return "Timed out"
        default: return "No longer needed"
        }
    }
}
