import SwiftUI

/// Text size for chat text, kept on this device (as on the web, where it is per device too).
enum TextSize {
    static let key = "textSize"
    static let range: ClosedRange<Double> = 14...22
    static var points: CGFloat {
        let saved = UserDefaults.standard.double(forKey: key)
        return CGFloat(saved == 0 ? 17 : min(max(saved, range.lowerBound), range.upperBound))
    }
}

/// "Advanced settings" on this device (the web app's Advanced toggle is per device too). Off: each screen shows the
/// everyday rows; on: every row, as the web app shows it in Advanced mode.
enum AdvancedSettings { static let key = "settingsAdvanced" }

/// Everything the settings screens read, loaded once and shared by the nested screens (so a screen that is already
/// open updates when its data arrives).
@MainActor @Observable
final class SettingsModel {
    enum Load: Equatable { case loading, loaded, failed }

    let api: ParleyAPI
    var rows: [SettingDef] = []
    var prefs: [String: Any] = [:]
    var push: [String: Any] = [:]
    var health: [HealthItem] = []
    var storage: StorageReport?
    var features: Set<String> = []
    var note: String?

    // Dictation vocabulary: the synced list plus the stamp that guards a write against another device's.
    var terms: [String] = []
    var termsLoad: Load = .loading
    private var termsStamp: Any?

    init(api: ParleyAPI) { self.api = api }

    func load() async {
        note = nil
        async let schema = try? api.settingsSchema()
        async let synced = try? api.prefs()
        async let pushPrefs = try? api.notificationPrefs()
        async let checks = try? api.health()
        async let disk = try? api.storage()
        async let offered = api.features()
        async let vocabulary: Void = loadTerms()
        if let s = await schema { rows = s }
        if let p = await synced { prefs = p }
        if let p = await pushPrefs { push = p }
        if let h = await checks { health = h.sorted { ($0.worst == "OK" ? 1 : 0, $0.name) < ($1.worst == "OK" ? 1 : 0, $1.name) } }
        if let d = await disk { storage = d }
        features = await offered
        await vocabulary
    }

    // MARK: Agent rows

    func row(_ id: String) -> SettingDef? { rows.first { $0.id == id } }

    func rows(category: String) -> [SettingDef] { rows.filter { ($0.category ?? "Agent") == category } }

    /// Write one row; show the agent's version of it afterwards, or put the old value back if it refused.
    func save(_ def: SettingDef, _ value: JSONValue) {
        guard let index = rows.firstIndex(where: { $0.id == def.id }) else { return }
        let before = rows[index]
        rows[index].value = value
        note = nil
        Task {
            do { rows[index] = try await api.setSetting(def.id, value: value) } catch {
                rows[index] = before
                note = "Couldn't change \(def.title): \(error.localizedDescription)"
            }
        }
    }

    // MARK: Synced settings (shared with the web app)

    func string(_ key: String, _ fallback: String) -> String { (prefs[key] as? String) ?? fallback }
    func number(_ key: String, _ fallback: Double) -> Double { (prefs[key] as? Double) ?? (prefs[key] as? String).flatMap(Double.init) ?? fallback }

    func setPref(_ key: String, _ value: Any) {
        let before = prefs[key]
        prefs[key] = value
        note = nil
        Task {
            do { try await api.setPref(key, value) } catch {
                prefs[key] = before
                note = "Couldn't save that setting: \(error.localizedDescription)"
            }
        }
    }

    // MARK: Push preferences

    func kindOn(_ kind: String) -> Bool { ((push["kinds"] as? [String: Any])?[kind] as? Bool) != false }

    func setKind(_ kind: String, _ on: Bool) {
        var kinds = push["kinds"] as? [String: Any] ?? [:]
        kinds[kind] = on
        push["kinds"] = kinds
        Task { do { try await api.setNotificationPrefs(["kinds": [kind: on]]) } catch { note = "Couldn't save the push setting." } }
    }

    var quietHours: (enabled: Bool, start: String, end: String) {
        let q = push["quiet_hours"] as? [String: Any] ?? [:]
        return (q["enabled"] as? Bool ?? false, q["start"] as? String ?? "22:00", q["end"] as? String ?? "07:00")
    }

    func setQuietHours(enabled: Bool, start: String, end: String) {
        let value: [String: Any] = ["enabled": enabled, "start": start, "end": end]
        push["quiet_hours"] = value
        Task { do { try await api.setNotificationPrefs(["quiet_hours": value]) } catch { note = "Couldn't save quiet hours." } }
    }

    // MARK: Vocabulary

    func loadTerms() async {
        if termsLoad != .loaded { termsLoad = .loading }
        do {
            let fresh = try await api.keyterms()
            terms = fresh.terms
            termsStamp = fresh.updatedAt
            termsLoad = .loaded
        } catch {
            if termsLoad != .loaded { termsLoad = .failed }
        }
    }

    /// Apply one edit and save it. Refused because another device changed the list meanwhile: read the list again,
    /// apply the same edit to it and save once more, so neither device's change is lost. Never writes a list that
    /// was not first read from the server (that would wipe it).
    func editTerms(_ edit: @escaping (inout [String]) -> Void) {
        guard termsLoad == .loaded else { return }
        edit(&terms)
        let attempt = terms, stamp = termsStamp
        Task {
            do {
                try await api.setKeyterms(attempt, baseUpdatedAt: stamp)
            } catch {
                guard let fresh = try? await api.keyterms() else {
                    note = "Couldn't save the vocabulary. Check the connection and try again."
                    return
                }
                var merged = fresh.terms
                edit(&merged)
                do { try await api.setKeyterms(merged, baseUpdatedAt: fresh.updatedAt) } catch {
                    note = "Couldn't save the vocabulary. Pull to refresh and try again."
                }
            }
            if let fresh = try? await api.keyterms() { terms = fresh.terms; termsStamp = fresh.updatedAt }
        }
    }
}

/// Settings, laid out like Claude's: one list of sections, each opening its own screen. The rows mirror the web
/// app's Settings (same synced values, same everyday/Advanced split); agent rows come from the agent's schema, so a
/// fork that adds a setting sees it here unchanged.
struct SettingsScreen: View {
    let api: ParleyAPI
    @State private var model: SettingsModel
    @AppStorage("serverURL") private var serverURL = ""
    @AppStorage(AdvancedSettings.key) private var advanced = false

    init(api: ParleyAPI) {
        self.api = api
        _model = State(initialValue: SettingsModel(api: api))
    }

    private var host: String { URL(string: serverURL)?.host ?? serverURL }
    private func offers(_ feature: String) -> Bool { model.features.isEmpty || model.features.contains(feature) }

    var body: some View {
        List {
            if let note = model.note { Section { Text(note).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger) } }
            Section {
                NavigationLink { ServerScreen() } label: {
                    HStack(spacing: Theme.Space.md) {
                        Image(systemName: "server.rack").font(.title3).frame(width: 44, height: 44)
                            .background(Theme.Colors.surfaceRaised, in: Circle())
                        VStack(alignment: .leading, spacing: 2) {
                            Text(host).lineLimit(1)
                            Text("Server").font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary)
                        }
                    }
                    .padding(.vertical, Theme.Space.xs)
                }
            }
            Section {
                NavigationLink { NotificationsSettings(model: model) } label: {
                    SettingsLabel("Notifications", icon: "bell", value: PushRouter.shared.status)
                }
                NavigationLink { DisplaySettings() } label: { SettingsLabel("Display", icon: "textformat.size") }
                NavigationLink { VoiceSettings(model: model) } label: { SettingsLabel("Voice", icon: "waveform") }
                NavigationLink { AgentSettings(model: model) } label: {
                    SettingsLabel("Agent", icon: "brain", value: model.row("model")?.optionLabel)
                }
            }
            Section {
                NavigationLink { IntegrationsSettings(model: model) } label: {
                    let failing = model.health.filter { $0.worst != "OK" }.count
                    SettingsLabel("Integrations", icon: "puzzlepiece.extension",
                                  value: model.health.isEmpty ? nil : failing == 0 ? "All OK" : "\(failing) need attention")
                }
                NavigationLink { StorageSettings(model: model) } label: {
                    SettingsLabel("Storage", icon: "internaldrive", value: model.storage.map { Format.bytes($0.totalBytes) })
                }
            }
            if advanced {
                Section {
                    if offers("jobs") { NavigationLink { TasksScreen(api: api) } label: { SettingsLabel("Tasks", icon: "clock.arrow.2.circlepath") } }
                    if offers("usage") { NavigationLink { UsageScreen(api: api) } label: { SettingsLabel("Usage", icon: "chart.bar") } }
                    if offers("skills") { NavigationLink { SkillsScreen(api: api) } label: { SettingsLabel("Skills", icon: "square.stack.3d.up") } }
                }
            }
            Section {
                Toggle(isOn: $advanced) { SettingsLabel("Advanced settings", icon: "slider.horizontal.3") }
            } footer: {
                Text("Shows every setting, as the web app's Advanced mode does: push categories, quiet hours, voice and send-word tuning, memory, tasks, usage and skills. On this phone only.")
            }
        }
        .settingsListStyle()
        .navigationTitle("Settings")
        .task { await model.load() }
        .refreshable { await model.load() }
    }
}

// MARK: - Building blocks

/// A row label in the Claude style: outline icon, title, then a quiet value before the chevron.
struct SettingsLabel: View {
    let title: String
    let icon: String
    var value: String?

    init(_ title: String, icon: String, value: String? = nil) {
        self.title = title
        self.icon = icon
        self.value = value
    }

    var body: some View {
        HStack(spacing: Theme.Space.md) {
            Image(systemName: icon).font(.body).frame(width: 28).foregroundStyle(Theme.Colors.text)
            Text(title).foregroundStyle(Theme.Colors.text)
            Spacer(minLength: Theme.Space.sm)
            if let value { Text(value).foregroundStyle(Theme.Colors.textSecondary).lineLimit(1) }
        }
        .padding(.vertical, 6)
    }
}

private extension View {
    func settingsListStyle() -> some View {
        listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Theme.Colors.bg)
            .navigationBarTitleDisplayMode(.inline)
            .tint(Theme.Colors.accent)
    }
}

/// "N more in Advanced settings", under a section that hides rows while Advanced is off.
private struct MoreInAdvanced: View {
    var count: Int?
    var body: some View {
        if let count, count > 0 { Text("\(count) more with Advanced settings on (bottom of Settings).") }
        else if count == nil { Text("More with Advanced settings on (bottom of Settings).") }
    }
}

private extension SettingDef {
    var optionLabel: String? {
        options?.first { $0.value == value }?.label ?? value.string
    }
}

// MARK: - Screens

private struct ServerScreen: View {
    @AppStorage("serverURL") private var serverURL = ""
    @State private var confirm = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        List {
            Section {
                LabeledContent("Address", value: serverURL).textSelection(.enabled)
                if let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String {
                    LabeledContent("App version", value: version)
                }
            }
            Section {
                Button("Change server", role: .destructive) { confirm = true }
            } footer: { Text("Signs this phone out of this server and asks for a new address.") }
        }
        .settingsListStyle()
        .navigationTitle("Server")
        .confirmationDialog("Change server?", isPresented: $confirm, titleVisibility: .visible) {
            Button("Change server", role: .destructive) { serverURL = ""; dismiss() }
        }
    }
}

private struct NotificationsSettings: View {
    let model: SettingsModel
    @AppStorage(AdvancedSettings.key) private var advanced = false
    @State private var testResult: String?
    @State private var testing = false

    private static let kinds: [(id: String, title: String, hint: String)] = [
        ("agent_reply", "Agent replies", "A reply lands in a chat you are not looking at"),
        ("cron", "Task results", "A scheduled task delivers its result"),
        ("approval", "Approvals", "The agent is waiting for your decision"),
    ]

    var body: some View {
        List {
            Section {
                LabeledContent("Push notifications", value: PushRouter.shared.status)
                if PushRouter.shared.status != "On" {
                    Button("Turn on notifications") { Task { await PushRouter.shared.enable() } }
                }
            } footer: {
                if !advanced { MoreInAdvanced() }
            }
            if advanced {
                Section {
                    ForEach(Self.kinds, id: \.id) { kind in
                        Toggle(isOn: Binding(get: { model.kindOn(kind.id) }, set: { model.setKind(kind.id, $0) })) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(kind.title)
                                Text(kind.hint).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                            }
                        }
                    }
                } header: { Text("Categories") } footer: { Text("Which events send a push. Shared with the web app.") }
                quietHours
                Section {
                    Button(testing ? "Sending…" : "Send test push") {
                        testing = true
                        Task { testResult = await model.api.testPush(); testing = false }
                    }
                    .disabled(testing)
                } footer: { Text(testResult ?? "Delivers to every registered device.") }
                let filters = model.rows(category: "Notifications")
                if !filters.isEmpty {
                    Section("Message filters") { ForEach(filters) { SettingRow(def: $0, save: model.save) } }
                }
            }
        }
        .settingsListStyle()
        .navigationTitle("Notifications")
    }

    @ViewBuilder private var quietHours: some View {
        let q = model.quietHours
        Section {
            Toggle("Quiet hours", isOn: Binding(get: { q.enabled }, set: { model.setQuietHours(enabled: $0, start: q.start, end: q.end) }))
            if q.enabled {
                DatePicker("From", selection: Binding(get: { Self.date(q.start) }, set: { model.setQuietHours(enabled: true, start: Self.hhmm($0), end: q.end) }),
                           displayedComponents: .hourAndMinute)
                DatePicker("Until", selection: Binding(get: { Self.date(q.end) }, set: { model.setQuietHours(enabled: true, start: q.start, end: Self.hhmm($0)) }),
                           displayedComponents: .hourAndMinute)
            }
        } footer: { Text("Holds back pushes that aren't urgent during this window.") }
    }

    private static func date(_ hhmm: String) -> Date {
        let parts = hhmm.split(separator: ":").compactMap { Int($0) }
        return Calendar.current.date(bySettingHour: parts.first ?? 0, minute: parts.count > 1 ? parts[1] : 0, second: 0, of: Date()) ?? Date()
    }

    private static func hhmm(_ date: Date) -> String {
        let c = Calendar.current.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
    }
}

private struct DisplaySettings: View {
    @AppStorage(TextSize.key) private var textSize = 17.0
    @AppStorage("appearance") private var appearance = ""

    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: Theme.Space.sm) {
                    HStack {
                        Image(systemName: "textformat.size.smaller")
                        Slider(value: $textSize, in: TextSize.range, step: 1)
                        Image(systemName: "textformat.size.larger")
                    }
                    Text("The quick brown fox jumps over the lazy dog.").font(.system(size: textSize)).foregroundStyle(Theme.Colors.textSecondary)
                }
            } header: { Text("Text size") } footer: { Text("Chat text on this phone.") }
            Section {
                Picker("Appearance", selection: $appearance) {
                    Text("Match system").tag("")
                    Text("Light").tag("light")
                    Text("Dark").tag("dark")
                }
            } footer: { Text("On this phone only.") }
        }
        .settingsListStyle()
        .navigationTitle("Display")
    }
}

private struct VoiceSettings: View {
    let model: SettingsModel
    @AppStorage(AdvancedSettings.key) private var advanced = false
    @State private var sendWord = ""
    @State private var delay = 0.0
    @State private var silence = 30.0

    private static let voices: [(id: String, name: String)] = [
        ("aura-2-thalia-en", "Thalia (F, warm)"), ("aura-2-luna-en", "Luna (F, soft)"), ("aura-2-athena-en", "Athena (F, mature)"),
        ("aura-2-hera-en", "Hera (F, confident)"), ("aura-2-stella-en", "Stella (F, friendly)"), ("aura-2-zeus-en", "Zeus (M, commanding)"),
        ("aura-2-orion-en", "Orion (M, deep)"), ("aura-2-arcas-en", "Arcas (M, natural)"), ("aura-2-perseus-en", "Perseus (M, youthful)"),
    ]

    var body: some View {
        List {
            Section {
                NavigationLink { VocabularySettings(model: model) } label: {
                    SettingsLabel("Dictation vocabulary", icon: "character.book.closed", value: vocabularyValue)
                }
            } footer: { if !advanced { MoreInAdvanced(count: 4) } }
            if advanced {
                Section {
                    Picker("Reading voice", selection: Binding(get: { model.string("voice", "aura-2-thalia-en") }, set: { model.setPref("voice", $0) })) {
                        ForEach(Self.voices, id: \.id) { Text($0.name).tag($0.id) }
                    }
                    .pickerStyle(.navigationLink)
                } footer: { Text("The voice that reads replies aloud and speaks in calls.") }
                Section {
                    LabeledContent("Send word") {
                        TextField("over", text: $sendWord).multilineTextAlignment(.trailing).autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                            .onSubmit { model.setPref("commitPhrase", sendWord.trimmingCharacters(in: .whitespaces)) }
                    }
                    slider("Send word delay", value: $delay, range: 0...4, step: 0.5, unit: "s") { model.setPref("commitDelaySec", delay) }
                    slider("Auto-send after silence", value: $silence, range: 0...60, step: 1, unit: "s", zero: "Off") { model.setPref("silenceSec", silence) }
                } header: { Text("Hands-free") } footer: {
                    Text("Saying the send word sends what you've said; so does a pause this long. Shared with the web app.")
                }
            }
        }
        .settingsListStyle()
        .navigationTitle("Voice")
        .onAppear(perform: sync)
        .onChange(of: model.prefs.count) { sync() }
    }

    private var vocabularyValue: String {
        switch model.termsLoad {
        case .loading: return "…"
        case .failed: return "Couldn't load"
        case .loaded: return model.terms.isEmpty ? "None" : "\(model.terms.count) terms"
        }
    }

    private func sync() {
        sendWord = model.string("commitPhrase", "over")
        delay = model.number("commitDelaySec", 0)
        silence = model.number("silenceSec", 30)
    }

    private func slider(_ title: String, value: Binding<Double>, range: ClosedRange<Double>, step: Double, unit: String,
                        zero: String? = nil, commit: @escaping () -> Void) -> some View {
        VStack(alignment: .leading) {
            HStack {
                Text(title)
                Spacer()
                let v = value.wrappedValue
                Text(v == 0 && zero != nil ? zero! : (step < 1 ? String(format: "%.1f", v) : String(Int(v))) + " " + unit)
                    .foregroundStyle(Theme.Colors.textSecondary).monospacedDigit()
            }
            Slider(value: value, in: range, step: step) { editing in if !editing { commit() } }
        }
    }
}

private struct VocabularySettings: View {
    let model: SettingsModel
    @State private var newTerm = ""

    var body: some View {
        List {
            Section {
                HStack {
                    TextField("Add a name or term", text: $newTerm).autocorrectionDisabled().onSubmit(add)
                    Button("Add", action: add).disabled(model.termsLoad != .loaded || newTerm.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            } footer: {
                Text("Names and terms the transcriber should get right. Shared with the web app. Swipe to remove.")
            }
            switch model.termsLoad {
            case .loading:
                Section { HStack { ProgressView(); Text("Loading…").foregroundStyle(Theme.Colors.textSecondary) } }
            case .failed:
                Section {
                    Text("Couldn't load the vocabulary from the server.").foregroundStyle(Theme.Colors.danger)
                    Button("Try again") { Task { await model.loadTerms() } }
                }
            case .loaded:
                if !model.terms.isEmpty {
                    Section("\(model.terms.count) terms") {
                        ForEach(model.terms.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }, id: \.self) { Text($0) }
                            .onDelete { offsets in
                                let sorted = model.terms.sorted { $0.localizedCaseInsensitiveCompare($1) == .orderedAscending }
                                let gone = Set(offsets.map { sorted[$0] })
                                model.editTerms { $0.removeAll { gone.contains($0) } }
                            }
                    }
                }
            }
        }
        .settingsListStyle()
        .navigationTitle("Dictation vocabulary")
        .task { await model.loadTerms() }
        .refreshable { await model.loadTerms() }
    }

    private func add() {
        let term = newTerm.trimmingCharacters(in: .whitespaces)
        guard !term.isEmpty, model.termsLoad == .loaded else { return }
        newTerm = ""
        model.editTerms { terms in if !terms.contains(term) { terms.append(term) } }
    }
}

private struct AgentSettings: View {
    let model: SettingsModel
    @AppStorage(AdvancedSettings.key) private var advanced = false

    private var all: [SettingDef] { model.rows(category: "Agent") }
    private var everyday: [SettingDef] { all.filter { $0.advanced != true } }
    private var groups: [(String, [SettingDef])] {
        let shown = advanced ? all : everyday
        var order: [String] = []
        for r in shown { let g = r.group ?? ""; if !order.contains(g) { order.append(g) } }
        return order.map { g in (g, shown.filter { ($0.group ?? "") == g }) }
    }

    var body: some View {
        List {
            if model.rows.isEmpty {
                Section { HStack { ProgressView(); Text("Loading…").foregroundStyle(Theme.Colors.textSecondary) } }
            }
            ForEach(groups, id: \.0) { group, defs in
                Section {
                    ForEach(defs) { SettingRow(def: $0, save: model.save) }
                } header: { if !group.isEmpty { Text(group) } }
            }
            if !advanced, all.count > everyday.count {
                Section { } footer: { MoreInAdvanced(count: all.count - everyday.count) }
            }
        }
        .settingsListStyle()
        .navigationTitle("Agent")
    }
}

private struct IntegrationsSettings: View {
    let model: SettingsModel

    var body: some View {
        List {
            if model.health.isEmpty {
                Section { Text("No status from the server yet.").foregroundStyle(Theme.Colors.textSecondary) }
            }
            ForEach(model.health) { item in
                HStack {
                    Circle().fill(item.worst == "OK" ? Theme.Colors.accent : item.worst == "FAIL" ? Theme.Colors.danger : Color.orange).frame(width: 8, height: 8)
                    Text(item.name).lineLimit(1)
                    Spacer()
                    Text(item.worst == "OK" ? "OK" : item.worst == "FAIL" ? "Failing" : "Warning").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                }
            }
        }
        .settingsListStyle()
        .navigationTitle("Integrations")
        .refreshable { await model.load() }
    }
}

private struct StorageSettings: View {
    let model: SettingsModel

    var body: some View {
        List {
            if let storage = model.storage {
                Section {
                    LabeledContent("Meeting audio", value: Format.bytes(storage.categories["capture_audio"]?.bytes ?? 0))
                    LabeledContent("Transcripts", value: Format.bytes(storage.categories["capture_text"]?.bytes ?? 0))
                    LabeledContent("Uploads", value: Format.bytes(storage.categories["uploads"]?.bytes ?? 0))
                    LabeledContent("Total", value: Format.bytes(storage.totalBytes))
                    if let free = storage.disk?.free { LabeledContent("Free on the server", value: Format.bytes(free)) }
                } footer: { Text("Parley's own data folder on the server.") }
            } else {
                Section { HStack { ProgressView(); Text("Measuring…").foregroundStyle(Theme.Colors.textSecondary) } }
            }
            let backups = model.health.flatMap { $0.checks(prefix: "backup_") }
            if !backups.isEmpty {
                Section("Backups") {
                    ForEach(backups, id: \.self) { check in
                        HStack(alignment: .top) {
                            Circle().fill(check.status == "OK" ? Theme.Colors.accent : check.status == "FAIL" ? Theme.Colors.danger : Color.orange)
                                .frame(width: 8, height: 8).padding(.top, 6)
                            Text(check.detail).font(Theme.Fonts.small)
                        }
                    }
                }
            }
        }
        .settingsListStyle()
        .navigationTitle("Storage")
        .refreshable { await model.load() }
    }
}

/// One settings row, drawn by its type. Read-only rows are shown as text.
private struct SettingRow: View {
    let def: SettingDef
    let save: (SettingDef, JSONValue) -> Void
    @State private var text = ""
    @State private var sliderValue = 0.0

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            switch def.type {
            case "toggle":
                Toggle(def.title, isOn: Binding(get: { def.value.bool ?? false }, set: { save(def, .bool($0)) })).disabled(def.readonly == true)
            case "enum":
                Picker(def.title, selection: Binding(get: { def.value }, set: { save(def, $0) })) {
                    let options = def.options ?? []
                    let groups = options.reduce(into: [String]()) { if !$0.contains($1.group ?? "") { $0.append($1.group ?? "") } }
                    ForEach(groups, id: \.self) { group in
                        Section(group) {
                            ForEach(options.filter { ($0.group ?? "") == group }, id: \.value) { option in
                                Text(option.label ?? option.value.string ?? "—").tag(option.value)
                            }
                        }
                    }
                    if !options.contains(where: { $0.value == def.value }) { Text(def.value.string ?? "—").tag(def.value) }
                }
                .pickerStyle(.navigationLink)
                .disabled(def.readonly == true)
            case "slider":
                HStack { Text(def.title); Spacer(); Text(String(Int(sliderValue))).foregroundStyle(Theme.Colors.textSecondary).monospacedDigit() }
                Slider(value: $sliderValue, in: (def.min ?? 0)...(max(def.max ?? 100, (def.min ?? 0) + 1)), step: def.step ?? 1) { editing in
                    if !editing { save(def, .number(sliderValue)) }
                }
                .onAppear { sliderValue = def.value.number ?? def.min ?? 0 }
                .disabled(def.readonly == true)
            case "string-list":
                Text(def.title)
                Text(def.value.strings.isEmpty ? "None" : def.value.strings.joined(separator: ", ")).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
            default:
                if def.readonly == true {
                    Text(def.title)
                    Text(def.value.string ?? "").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).textSelection(.enabled)
                } else {
                    Text(def.title)
                    TextField(def.placeholder ?? "", text: $text, axis: .vertical).lineLimit(1...4)
                        .onAppear { text = def.value.string ?? "" }
                        .onSubmit { save(def, .string(text)) }
                }
            }
            if let description = def.description, !description.isEmpty {
                Text(description).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
            }
        }
    }
}
