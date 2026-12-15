import Charts
import SwiftUI

/// A screen that loads something from the server: spinner first, the reason if it fails, pull to refresh.
private struct Loading<Value, Content: View>: View {
    let load: () async throws -> Value
    @ViewBuilder let content: (Value, @escaping () async -> Void) -> Content
    @State private var value: Value?
    @State private var failure: String?

    var body: some View {
        Group {
            if let value {
                content(value, reload)
            } else if let failure {
                ContentUnavailableView("Couldn't load", systemImage: "exclamationmark.triangle", description: Text(failure))
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Theme.Colors.bg)
        .task { await reload() }
        .refreshable { await reload() }
    }

    private func reload() async {
        do { value = try await load(); failure = nil } catch is CancellationError {} catch {
            if value == nil { failure = error.localizedDescription }
        }
    }
}

// MARK: Tasks

/// Scheduled jobs: what ran, what is coming, what is paused. A job opens to its prompt and schedule, with Run now
/// and Pause.
struct TasksScreen: View {
    let api: ParleyAPI
    @State private var filter = "All"

    var body: some View {
        Loading(load: { try await api.jobList() }) { list, reload in
            let jobs = list.data
            let live = jobs.filter { !$0.isPaused }, paused = jobs.filter(\.isPaused), errors = jobs.filter(\.hasError)
            let shown = filter == "Live" ? live : filter == "Paused" ? paused : filter == "Errors" ? errors : jobs
            List {
                Section {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: Theme.Space.sm) {
                            ForEach([("All", jobs.count), ("Live", live.count), ("Paused", paused.count), ("Errors", errors.count)], id: \.0) { name, count in
                                Button { filter = name } label: {
                                    Text("\(name) \(count)").font(Theme.Fonts.caption.weight(.medium))
                                        .foregroundStyle(filter == name ? Theme.Colors.text : Theme.Colors.textSecondary)
                                        .padding(.horizontal, Theme.Space.md).padding(.vertical, 7)
                                        .background(filter == name ? Theme.Colors.userBubble : Theme.Colors.surface, in: Capsule())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                    .listRowBackground(Color.clear)
                    .listRowInsets(EdgeInsets(top: 4, leading: Theme.Space.lg, bottom: 4, trailing: Theme.Space.lg))
                }
                ForEach(Schedule.group(shown, now: Date()), id: \.title) { group in
                    Section(group.title) {
                        ForEach(group.jobs) { job in
                            NavigationLink { TaskDetail(api: api, job: job, options: list.options, changed: reload) } label: { TaskRow(job: job, recent: group.title == "Ran recently") }
                        }
                    }
                }
                if shown.isEmpty {
                    ContentUnavailableView(filter == "Errors" ? "No errors" : "Nothing here", systemImage: "clock").listRowBackground(Color.clear)
                }
            }
            .scrollContentBackground(.hidden)
        }
        .navigationTitle("Tasks")
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct TaskRow: View {
    let job: Job
    let recent: Bool

    var body: some View {
        HStack(spacing: Theme.Space.md) {
            Circle().fill(job.hasError ? Theme.Colors.danger : job.isPaused ? Theme.Colors.textSecondary.opacity(0.5) : Theme.Colors.accent)
                .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 2) {
                Text(job.name).font(Theme.Fonts.body).lineLimit(1)
                Group {
                    if recent, let last = job.lastRunDate {
                        let age = ChatSection.shortAge(last, now: Date())
                        Text((age == "now" ? "Ran just now" : age.first?.isNumber == true && age.last?.isLetter == true ? "Ran \(age) ago" : "Ran \(age)") + (job.hasError ? " · failed" : ""))
                    } else if let next = job.nextRun, !job.isPaused {
                        Text(next.formatted(date: .omitted, time: .shortened) + " · " + Schedule.describe(job.schedule))
                    } else {
                        Text(Schedule.describe(job.schedule))
                    }
                }
                .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(1)
            }
        }
    }
}

private struct TaskDetail: View {
    let api: ParleyAPI
    @State var job: Job
    let options: JobOptions?
    let changed: () async -> Void
    @State private var busy = false
    @State private var note: String?
    @State private var runs: [JobRun]?
    @State private var confirmDelete = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: Theme.Space.sm) {
                    HStack(alignment: .top) {
                        Text(job.name).font(Theme.Fonts.title.weight(.semibold))
                        Spacer()
                        Text(job.isRunning ? "Running" : job.isPaused ? "Paused" : job.hasError ? "Error" : "Active")
                            .font(Theme.Fonts.caption.weight(.semibold))
                            .foregroundStyle(job.hasError ? Theme.Colors.danger : job.isPaused ? Theme.Colors.textSecondary : Theme.Colors.accent)
                            .padding(.horizontal, Theme.Space.sm).padding(.vertical, 3)
                            .background(Theme.Colors.surfaceRaised, in: Capsule())
                    }
                    Text(Schedule.describe(job.schedule)).font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary)
                    if let next = job.nextRun, !job.isPaused {
                        Text(next, style: .relative).font(Theme.Fonts.title.weight(.semibold))
                        Text("Next run · " + next.formatted(date: .abbreviated, time: .shortened)).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                    }
                }
                HStack {
                    Button { act { try await api.runJob(job.id) } } label: { Label("Run now", systemImage: "play.fill").frame(maxWidth: .infinity) }
                    Divider()
                    Button { act { try await api.setJob(job.id, enabled: job.isPaused) } } label: {
                        Label(job.isPaused ? "Resume" : "Pause", systemImage: job.isPaused ? "play" : "pause.fill").frame(maxWidth: .infinity)
                    }
                }
                .buttonStyle(.borderless)
                .disabled(busy)
                if let note { Text(note).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary) }
            }
            if let prompt = job.prompt, !prompt.isEmpty {
                Section("Prompt") { Text(prompt).font(Theme.Fonts.small).textSelection(.enabled) }
            }
            Section("Configuration") {
                LabeledContent("Schedule", value: job.schedule ?? "—")
                picker("Deliver to", value: job.deliver ?? "", choices: options?.deliver) { value in act { try await api.updateJob(job.id, ["deliver": value]) } }
                picker("Model", value: job.model ?? "", choices: options?.model) { value in act { try await api.updateJob(job.id, ["model": value]) } }
                if let skills = job.skills, !skills.isEmpty { LabeledContent("Skills", value: skills.joined(separator: ", ")) }
            }
            if let last = job.lastRunDate {
                Section("Last run") {
                    LabeledContent("When", value: last.formatted(date: .abbreviated, time: .shortened))
                    LabeledContent("Result", value: job.lastRun?.status ?? job.lastStatus ?? "—")
                    if let ms = job.lastRun?.durationMs { LabeledContent("Took", value: String(format: "%.1f s", ms / 1000)) }
                    if let error = job.lastError ?? job.lastRun?.error, !error.isEmpty { Text(error).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger) }
                }
            }
            if let runs, !runs.isEmpty {
                Section("History") {
                    ForEach(runs) { run in
                        HStack(alignment: .top, spacing: Theme.Space.sm) {
                            Circle().fill(run.status == "succeeded" ? Theme.Colors.accent : run.status == "running" ? Color.orange : Theme.Colors.danger)
                                .frame(width: 7, height: 7).padding(.top, 6)
                            VStack(alignment: .leading, spacing: 2) {
                                Text([run.started?.formatted(date: .abbreviated, time: .shortened), run.status?.capitalized,
                                      run.durationMs.map { String(format: "%.1f s", $0 / 1000) }, run.source == "manual" ? "run by hand" : nil]
                                    .compactMap { $0 }.joined(separator: " · "))
                                    .font(Theme.Fonts.small)
                                if let note = run.note, !note.isEmpty { Text(note).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary) }
                                if let error = run.error, !error.isEmpty { Text(error).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger).textSelection(.enabled) }
                            }
                        }
                    }
                }
            }
            Section {
                Button("Delete job", role: .destructive) { confirmDelete = true }.disabled(busy)
            }
        }
        .task { runs = try? await api.jobRuns(job.id) }
        .confirmationDialog("Delete \"\(job.name)\"?", isPresented: $confirmDelete, titleVisibility: .visible) {
            Button("Delete job", role: .destructive) {
                Task {
                    do { try await api.deleteJob(job.id); await changed(); dismiss() } catch { note = "Couldn't delete it: \(error.localizedDescription)" }
                }
            }
        } message: { Text("The scheduled job is removed from the agent. This cannot be undone.") }
        .scrollContentBackground(.hidden)
        .background(Theme.Colors.bg)
        .navigationTitle(job.name)
        .navigationBarTitleDisplayMode(.inline)
        .tint(Theme.Colors.accent)
    }

    private func act(_ change: @escaping () async throws -> Job) {
        busy = true
        note = nil
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        Task {
            do { job = try await change(); await changed(); runs = try? await api.jobRuns(job.id) } catch { note = "That didn't work: \(error.localizedDescription)" }
            busy = false
        }
    }

    /// A picker over the agent's choices, grouped as it groups them; just the value when it offers none.
    @ViewBuilder private func picker(_ title: String, value: String, choices: [JobOptions.Option]?, set: @escaping (String) -> Void) -> some View {
        if let choices, !choices.isEmpty {
            let groups = choices.reduce(into: [String]()) { if !$0.contains($1.group ?? "") { $0.append($1.group ?? "") } }
            Picker(title, selection: Binding(get: { value }, set: { if $0 != value { set($0) } })) {
                ForEach(groups, id: \.self) { group in
                    Section(group) { ForEach(choices.filter { ($0.group ?? "") == group }, id: \.value) { Text($0.label).tag($0.value) } }
                }
                if !choices.contains(where: { $0.value == value }) { Text(value.isEmpty ? "Default" : value).tag(value) }
            }
            .pickerStyle(.navigationLink)
            .disabled(busy)
        } else {
            LabeledContent(title, value: value.isEmpty ? "Default" : value)
        }
    }
}

// MARK: Usage

/// Tokens and cost over a period: a headline number, a bar per day, totals, and a line per model.
struct UsageScreen: View {
    let api: ParleyAPI
    @State private var days = 30
    @State private var showCost = false

    var body: some View {
        Loading(load: { try await api.usage(days: days) }) { usage, _ in
            List {
                Section {
                    VStack(alignment: .leading, spacing: Theme.Space.sm) {
                        HStack(alignment: .top) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(showCost ? "Estimated cost" : "Processed tokens").font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary)
                                Text(showCost ? usage.totals.estimatedCost.formatted(.currency(code: "USD")) : usage.totals.processed.formatted(.number.precision(.fractionLength(0))))
                                    .font(.system(.title, design: .rounded).weight(.semibold))
                                Text("Across \(Int(usage.totals.sessions)) sessions.").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                            }
                            Spacer()
                            Picker("", selection: $showCost) { Text("Tokens").tag(false); Text("Cost").tag(true) }.pickerStyle(.segmented).frame(width: 150)
                        }
                        Chart(usage.daily) { day in
                            if showCost {
                                BarMark(x: .value("Day", day.date ?? Date(), unit: .day), y: .value("Cost", day.estimatedCost)).foregroundStyle(Theme.Colors.accent)
                            } else {
                                BarMark(x: .value("Day", day.date ?? Date(), unit: .day), y: .value("Tokens", day.inputTokens)).foregroundStyle(by: .value("Kind", "Input"))
                                BarMark(x: .value("Day", day.date ?? Date(), unit: .day), y: .value("Tokens", day.outputTokens)).foregroundStyle(by: .value("Kind", "Output"))
                                BarMark(x: .value("Day", day.date ?? Date(), unit: .day), y: .value("Tokens", day.cacheReadTokens)).foregroundStyle(by: .value("Kind", "Cache read"))
                            }
                        }
                        .chartForegroundStyleScale(["Input": Theme.Colors.accent, "Output": Color.orange, "Cache read": Theme.Colors.textSecondary.opacity(0.45)])
                        .chartYAxis { AxisMarks { value in AxisGridLine(); AxisValueLabel { if let n = value.as(Double.self) { Text(showCost ? "$\(Int(n))" : Format.compact(n)) } } } }
                        .frame(height: 200)
                    }
                    .padding(.vertical, Theme.Space.xs)
                }
                Section("Totals") {
                    LabeledContent("Processed tokens", value: Format.compact(usage.totals.processed))
                    LabeledContent("Input (uncached)", value: Format.compact(usage.totals.inputTokens))
                    LabeledContent("Output", value: Format.compact(usage.totals.outputTokens))
                    LabeledContent("Cached input", value: Format.compact(usage.totals.cacheReadTokens))
                    LabeledContent("Cache hit rate", value: usage.totals.cacheHitRate.formatted(.percent.precision(.fractionLength(0))))
                    LabeledContent("Model calls", value: Format.compact(usage.totals.apiCalls))
                    LabeledContent("Estimated cost", value: usage.totals.estimatedCost.formatted(.currency(code: "USD")))
                }
                Section("By model") {
                    ForEach(usage.byModel) { model in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(model.model).font(Theme.Fonts.body)
                            let share = usage.totals.processed > 0 ? model.processed / usage.totals.processed : 0
                            Text("\(model.provider) · \(share.formatted(.percent.precision(.fractionLength(0)))) of tokens · \(Format.compact(model.processed)) · \(Int(model.sessions)) sessions")
                                .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
        }
        .id(days)
        .safeAreaInset(edge: .top) {
            Picker("Period", selection: $days) {
                Text("24 hours").tag(1); Text("7 days").tag(7); Text("30 days").tag(30); Text("90 days").tag(90)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, Theme.Space.lg).padding(.vertical, Theme.Space.sm)
            .background(Theme.Colors.bg)
        }
        .navigationTitle("Usage")
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: Skills

struct SkillsScreen: View {
    let api: ParleyAPI
    @State private var search = ""

    var body: some View {
        Loading(load: { try await api.skills() }) { skills, _ in
            let q = search.trimmingCharacters(in: .whitespaces)
            let shown = q.isEmpty ? skills : skills.filter { $0.name.localizedCaseInsensitiveContains(q) || $0.description.localizedCaseInsensitiveContains(q) }
            let categories = Dictionary(grouping: shown, by: \.category)
            List {
                ForEach(categories.keys.sorted(), id: \.self) { category in
                    Section(category.isEmpty ? "Other" : category) {
                        ForEach(categories[category] ?? []) { skill in
                            NavigationLink { AgentFileScreen(api: api, kind: "skill", id: skill.name, title: skill.name) } label: {
                                VStack(alignment: .leading, spacing: 3) {
                                    HStack(spacing: Theme.Space.sm) {
                                        Text(skill.name).font(Theme.Fonts.body)
                                        if !skill.enabled { tag("Off") }
                                        if let source = skill.sourceLabel { tag(source) }
                                    }
                                    Text(skill.description).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(3)
                                }
                            }
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .searchable(text: $search, prompt: "\(skills.count) skills")
        }
        .navigationTitle("Skills")
        .navigationBarTitleDisplayMode(.inline)
    }

    private func tag(_ text: String) -> some View {
        Text(text).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
            .padding(.horizontal, 6).padding(.vertical, 1).background(Theme.Colors.surfaceRaised, in: Capsule())
    }
}
