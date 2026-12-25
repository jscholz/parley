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

    /// Mark every chat read (the per-chat read pointer is the one unread truth, so this clears the badge everywhere).
    func markAllRead() async -> String {
        guard let chats = try? await api.unreadChats() else { return "Couldn't reach the server." }
        for chat in chats { await api.markSeen(chat: chat.chatID) }
        return chats.isEmpty ? "Nothing was unread." : "Marked \(chats.count) chat\(chats.count == 1 ? "" : "s") read."
    }

    /// Put a freshly run check or integration in place of the old one.
    func replace(_ item: HealthItem) {
        if let i = health.firstIndex(where: { $0.id == item.id }) { health[i] = item }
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
        // Settings can open before the call menu has migrated legacy privacy.
        let preserveOff = key == "callKeepAudio" && CallPrivacy.legacyValue(in: prefs) == "off"
        let before = prefs[key]
        if !preserveOff { prefs[key] = value }
        note = nil
        Task {
            do {
                if preserveOff {
                    try await api.setPref("callOffRecord", true)
                    prefs["callOffRecord"] = true
                    prefs[key] = value
                }
                try await api.setPref(key, value)
            } catch {
                prefs[key] = before
                if key == "agentName" { UserDefaults.standard.set(before, forKey: key) }
                if ["agentName", "agentAliases", "agentAbout", "meetingAgentSpeak"].contains(key) {
                    NotificationCenter.default.post(name: LiveAgentProfile.changed, object: LiveAgentProfile.fields(prefs))
                }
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
            }
            Section {
                NavigationLink { AgentSettings(model: model) } label: {
                    SettingsLabel("Agent", icon: "brain", value: model.row("model")?.optionLabel)
                }
                NavigationLink { IntegrationsSettings(model: model) } label: {
                    let failing = model.health.filter { $0.worst != "OK" }.count
                    SettingsLabel("Integrations", icon: "puzzlepiece.extension",
                                  value: model.health.isEmpty ? nil : failing == 0 ? "All OK" : "\(failing) need attention")
                }
                NavigationLink { StorageSettings(model: model) } label: {
                    SettingsLabel("Storage", icon: "internaldrive", value: model.storage.map { Format.bytes($0.totalBytes) })
                }
            }
            Section {
                NavigationLink { VoiceSettings(model: model) } label: { SettingsLabel("Voice", icon: "waveform") }
                NavigationLink { MeetingsSettings(model: model) } label: { SettingsLabel("Meetings", icon: "person.2") }
            }
            if advanced {
                Section {
                    if offers("jobs") { NavigationLink { TasksScreen(api: api) } label: { SettingsLabel("Tasks", icon: "clock.arrow.2.circlepath") } }
                    if offers("usage") { NavigationLink { UsageScreen(api: api) } label: { SettingsLabel("Usage", icon: "chart.bar") } }
                    if offers("skills") { NavigationLink { SkillsScreen(api: api) } label: { SettingsLabel("Skills", icon: "bolt") } }
                    NavigationLink { EchoTestScreen(api: api) } label: { SettingsLabel("Echo test", icon: "waveform") }
                    NavigationLink { MemoryFilesScreen(api: api) } label: { SettingsLabel("Memory files", icon: "doc.text") }
                }
            }
            Section {
                Toggle(isOn: $advanced) { SettingsLabel("Advanced settings", icon: "slider.horizontal.3") }
            } footer: {
                Text("Shows every setting, as the web app's Advanced mode does: Tasks, Usage, Skills and Memory files, plus the advanced rows inside each section. On this phone only. Hotkeys and window layout are desktop-only and stay in the web app.")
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
    @State private var marking = false
    @State private var markResult: String?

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
                } header: { Text("Categories") } footer: { Text("Which events send a push. Synced across devices.") }
                Section {
                    Button(marking ? "Marking…" : "Mark all read") {
                        marking = true
                        Task { markResult = await model.markAllRead(); marking = false }
                    }
                    .disabled(marking)
                } header: { Text("App-icon badge") } footer: { Text(markResult ?? "Clears the unread count across all chats, on every device.") }
                // Only what can be changed: read-only rows (the built-in filters) are not settings.
                let filters = model.rows(category: "Notifications").filter { $0.readonly != true }
                if !filters.isEmpty {
                    Section("Message filters") { ForEach(filters) { SettingRow(def: $0, save: model.save) } }
                }
            }
        }
        .settingsListStyle()
        .navigationTitle("Notifications")

    }

}

private struct DisplaySettings: View {
    @AppStorage(TextSize.key) private var textSize = 17.0
    @AppStorage("appearance") private var appearance = ""
    @AppStorage(Haptics.key) private var haptics = true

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
            Section {
                Toggle("Haptic feedback", isOn: $haptics)
            } footer: {
                Text("Every vibration Parley makes: sending, copying, pinning, attaching, approvals, recording. On this phone only. The taps iOS itself makes in menus are under the iPhone's Settings › Sounds & Haptics › System Haptics.")
            }
        }
        .settingsListStyle()
        .navigationTitle("Display")
    }
}

private struct VoiceSettings: View {
    @Environment(CallSession.self) private var call
    let model: SettingsModel
    @AppStorage(AdvancedSettings.key) private var advanced = false
    @State private var profileName = ""
    @State private var aliases = ""
    @State private var about = ""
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
            // VERIFY-COMPILE: Check multiline profile fields and Save in the Voice list.
            Section("Agent profile") {
                TextField("Name", text: $profileName)
                Text("Leave blank to display “Agent” with no wake name.")
                    .font(.caption).foregroundStyle(.secondary)
                TextField("Also answers to", text: $aliases, prompt: Text("Also answers to (comma-separated)"))
                TextField("About the agent", text: $about, axis: .vertical)
                    .lineLimit(2...6)
                Button("Save profile") {
                    profileName = String(profileName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(64))
                    model.setPref("agentName", profileName)
                    UserDefaults.standard.set(profileName, forKey: "agentName")
                    let names = aliases.split(separator: ",").map {
                        String(String($0).trimmingCharacters(in: .whitespacesAndNewlines).prefix(64))
                    }.filter { !$0.isEmpty }
                    let saved = Array(names.prefix(8))
                    aliases = saved.joined(separator: ", ")
                    about = String(about.prefix(1000))
                    model.setPref("agentAliases", saved)
                    model.setPref("agentAbout", about)
                    NotificationCenter.default.post(name: LiveAgentProfile.changed, object: LiveAgentProfile.fields(model.prefs))
                }
            }
            Section {
                NavigationLink { VocabularySettings(model: model) } label: {
                    SettingsLabel("Dictation vocabulary", icon: "character.book.closed", value: vocabularyValue)
                }
            } footer: { if !advanced { MoreInAdvanced(count: 4) } }
            if call.styles.count > 1 {
                Section {
                    Menu {
                        CallStylePicker(selection: Binding(get: { call.selection }, set: { call.selection = $0 }))
                    } label: {
                        SettingsLabel("Call style", icon: "waveform", value: call.selection.label)
                    }
                    .disabled(call.privacy.offRecord)
                }
            }
            if advanced {
                Section {
                    Picker("Reading voice", selection: Binding(get: { model.string("voice", "aura-2-thalia-en") }, set: { model.setPref("voice", $0) })) {
                        ForEach(Self.voices, id: \.id) { Text($0.name).tag($0.id) }
                    }
                    .pickerStyle(.navigationLink)
                } footer: { Text("The voice that reads replies aloud and speaks in calls.") }
                Section {
                    Toggle("Keep call audio for troubleshooting", isOn: Binding(
                        get: { CallPrivacy(prefs: model.prefs).keepAudio },
                        set: { model.setPref("callKeepAudio", $0) }))
                } footer: {
                    Text("Records call audio and camera frames so a problem can be investigated. Off: calls keep text only.")
                }
                Section {
                    Toggle("Live transcription", isOn: Binding(get: { call.liveTranscription },
                                                               set: { call.liveTranscription = $0 }))
                        .disabled(!call.canChooseTranscription)
                    Toggle(isOn: Binding(get: { model.prefs["dictationTwoPass"] as? Bool ?? true }, set: { model.setPref("dictationTwoPass", $0) })) {
                        Text("Polish live transcription")
                    }
                } footer: {
                    Text("Live transcription applies to the mic and Turn-based calls. With polishing on, dictation gets a second pass for punctuation when you stop.")
                }
                Section {
                    LabeledContent("Send word") {
                        TextField("over", text: $sendWord).multilineTextAlignment(.trailing).autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                            .onSubmit { model.setPref("commitPhrase", sendWord.trimmingCharacters(in: .whitespaces)) }
                    }
                    slider("Send word delay", value: $delay, range: 0...4, step: 0.5, unit: "s") { model.setPref("commitDelaySec", delay) }
                    slider("Auto-send after silence", value: $silence, range: 0...60, step: 1, unit: "s", zero: "Off") { model.setPref("silenceSec", silence) }
                } header: { Text("Hands-free") } footer: {
                    Text("Saying the send word sends what you've said; so does a pause this long. Synced across devices.")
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
        profileName = model.string("agentName", "")
        aliases = (model.prefs["agentAliases"] as? [String] ?? []).joined(separator: ", ")
        about = model.string("agentAbout", "")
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
                Text("Names and terms the transcriber should get right. Synced across devices. Swipe to remove.")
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

    /// Settings only: read-only rows (status lines) are not shown (2026-12-18: a setting is editable or hidden).
    private var all: [SettingDef] { model.rows(category: "Agent").filter { $0.readonly != true } }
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
    @AppStorage(AdvancedSettings.key) private var advanced = false

    private var system: [HealthItem] { model.health.filter { $0.integration == nil } }
    private var integrations: [HealthItem] { model.health.filter { $0.integration != nil } }

    var body: some View {
        List {
            if model.health.isEmpty {
                Section { Text("No status from the server yet.").foregroundStyle(Theme.Colors.textSecondary) }
            }
            if !system.isEmpty {
                Section { ForEach(system) { row($0) } } header: { Text("System checks") } footer: {
                    Text("The daily health runs on the server. Open one for its full report.")
                }
            }
            if !integrations.isEmpty {
                Section("Integrations") { ForEach(integrations) { row($0) } }
            }
            if advanced {
                Section {
                    NavigationLink { CatalogScreen(model: model) } label: { Label("Add integration", systemImage: "plus") }
                } footer: {
                    Text("For something you built yourself (a scraper, a local service), ask the agent to register it; it then shows up here with a Test button.")
                }
            }
        }
        .settingsListStyle()
        .navigationTitle("Integrations")
        .refreshable { await model.load() }
    }

    private func row(_ item: HealthItem) -> some View {
        NavigationLink { HealthDetail(model: model, id: item.id) } label: {
            HStack(spacing: Theme.Space.md) {
                Circle().fill(HealthStyle.color(item.worst)).frame(width: 8, height: 8)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.name).lineLimit(1)
                    if let summary = HealthStyle.summary(item) {
                        Text(summary).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(1)
                    }
                }
                Spacer(minLength: Theme.Space.sm)
                Text(HealthStyle.word(item.worst)).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
            }
        }
    }
}

private enum HealthStyle {
    static func color(_ worst: String?) -> Color {
        switch worst {
        case "OK": return Theme.Colors.accent
        case "FAIL", "CRASHED": return Theme.Colors.danger
        case "WARN": return Color.orange
        default: return Theme.Colors.textSecondary
        }
    }

    static func word(_ worst: String?) -> String {
        switch worst {
        case "OK": return "OK"
        case "FAIL": return "Failing"
        case "CRASHED": return "Crashed"
        case "WARN": return "Warning"
        default: return "Unknown"
        }
    }

    /// The first thing wrong, for the list row: a system check's first failing/warning line, else nothing.
    static func summary(_ item: HealthItem) -> String? {
        guard item.worst != "OK" else { return nil }
        let bad = item.lines.first { $0.status == "FAIL" } ?? item.lines.first { $0.status == "WARN" }
        return bad?.text
    }

    static func ago(_ iso: String?) -> String? {
        guard let iso else { return nil }
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return nil }
        return RelativeDateTimeFormatter().localizedString(for: date, relativeTo: Date())
    }
}

/// One check or integration: what it is, its latest report line by line, and what can be done about it — the
/// same actions the web app offers (Test / Run now, Connect or Reconnect with the provider, Remove, Docs).
private struct HealthDetail: View {
    let model: SettingsModel
    let id: String
    @State private var busy: String?
    @State private var outcome: String?
    @State private var flowID: String?
    @State private var confirming: HealthItem.Action?
    @State private var onlyProblems = false
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss

    private var item: HealthItem? { model.health.first { $0.id == id } }

    var body: some View {
        List {
            if let item {
                Section {
                    HStack(spacing: Theme.Space.sm) {
                        Circle().fill(HealthStyle.color(item.worst)).frame(width: 10, height: 10)
                        Text(HealthStyle.word(item.worst)).font(Theme.Fonts.body.weight(.semibold))
                        Spacer()
                        if let counts = item.counts, item.integration == nil {
                            Text("\(counts.fail ?? 0) fail · \(counts.warn ?? 0) warn · \(counts.ok ?? 0) ok")
                                .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                        }
                    }
                    Text(meta(item)).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                    if let description = item.integration?.description, !description.isEmpty {
                        Text(description).font(Theme.Fonts.small)
                    }
                }
                actions(item)
                if let setup = item.integration?.setupMarkdown, !setup.isEmpty {
                    Section("Setup") {
                        Text((try? AttributedString(markdown: setup, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(setup))
                            .font(Theme.Fonts.small).textSelection(.enabled)
                    }
                }
                report(item)
            } else {
                Section { Text("This item is no longer listed.").foregroundStyle(Theme.Colors.textSecondary) }
            }
        }
        .settingsListStyle()
        .navigationTitle(item?.name ?? "Integration")
        .confirmationDialog(confirming.map { "\($0.label) \(item?.name ?? "")?" } ?? "", isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                            titleVisibility: .visible, presenting: confirming) { action in
            Button(action.label, role: action.danger == true ? .destructive : nil) { start(action) }
        } message: { action in Text(action.message ?? "") }
        .onDisappear { if let flowID { Task { await model.api.cancelHealthFlow(flowID) } } }
    }

    private func meta(_ item: HealthItem) -> String {
        var bits: [String] = []
        if let integration = item.integration {
            if let connected = integration.connected { bits.append(connected ? "Connected" : "Not connected") }
            if let account = integration.account, !account.isEmpty { bits.append(account) }
            if let ago = HealthStyle.ago(item.lastRunAt) { bits.append("tested \(ago)") }
            else { bits.append(item.canRun == true ? "not tested yet" : "status from configuration") }
        } else {
            bits.append(HealthStyle.ago(item.lastRunAt).map { "Last run \($0)" } ?? "Not run yet")
        }
        return bits.joined(separator: " · ")
    }

    @ViewBuilder private func actions(_ item: HealthItem) -> some View {
        let declared = item.integration?.actions ?? []
        let docs = item.integration?.docsURL.flatMap(URL.init(string:))
        if !declared.isEmpty || item.canRun == true || docs != nil || busy != nil || outcome != nil {
            Section {
                ForEach(declared, id: \.id) { action in
                    Button(role: action.danger == true ? .destructive : nil) {
                        if action.flow == "confirm" { confirming = action } else { start(action) }
                    } label: { Label(action.label, systemImage: action.flow == "oauth" ? "person.badge.key" : action.danger == true ? "trash" : "bolt") }
                    .disabled(busy != nil)
                }
                if item.canRun == true {
                    Button { run() } label: {
                        Label(item.integration == nil ? "Run now" : "Test", systemImage: "arrow.clockwise")
                    }
                    .disabled(busy != nil)
                }
                if let docs {
                    Button { openURL(docs) } label: { Label("Docs", systemImage: "book") }
                }
                if let busy {
                    HStack(spacing: Theme.Space.sm) {
                        ProgressView()
                        Text(busy).font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary)
                        Spacer()
                        if flowID != nil {
                            Button("Cancel") { if let flowID { Task { await model.api.cancelHealthFlow(flowID) } } }
                                .font(Theme.Fonts.small)
                        }
                    }
                } else if let outcome {
                    Text(outcome).font(Theme.Fonts.small).foregroundStyle(Theme.Colors.textSecondary)
                }
            } footer: {
                if item.canRun == true, item.integration == nil {
                    Text("Re-runs the check on the server (up to a few minutes). No digest is sent.")
                }
            }
        }
    }

    @ViewBuilder private func report(_ item: HealthItem) -> some View {
        let lines = item.lines
        let problems = lines.filter { $0.status == "FAIL" || $0.status == "WARN" }
        if !lines.isEmpty {
            Section {
                ForEach(Array((onlyProblems ? problems : lines).enumerated()), id: \.offset) { _, line in
                    HStack(alignment: .top, spacing: Theme.Space.sm) {
                        if let status = line.status {
                            Circle().fill(HealthStyle.color(status)).frame(width: 7, height: 7).padding(.top, 5)
                        }
                        Text(line.text).font(.system(.footnote, design: line.status == nil ? .default : .monospaced))
                            .foregroundStyle(line.status == "OK" ? Theme.Colors.textSecondary : Theme.Colors.text)
                            .textSelection(.enabled)
                    }
                }
            } header: {
                HStack {
                    Text("Report")
                    Spacer()
                    if !problems.isEmpty, problems.count < lines.count {
                        Button(onlyProblems ? "Show all" : "Problems only") { onlyProblems.toggle() }
                            .font(Theme.Fonts.caption).textCase(nil)
                    }
                }
            }
        }
    }

    private func run() {
        guard let item else { return }
        busy = item.integration == nil ? "Running…" : "Testing…"
        outcome = nil
        Task {
            do {
                let fresh = try await model.api.runHealth(item.id)
                model.replace(fresh)
                outcome = "\(HealthStyle.word(fresh.worst)) just now."
            } catch {
                outcome = "Couldn't run it: \(error.localizedDescription)"
            }
            busy = nil
        }
    }

    /// Start an action; a sign-in opens in Safari while this screen polls the flow until it settles.
    private func start(_ action: HealthItem.Action) {
        busy = action.flow == "oauth" ? "Opening the sign-in…" : "Working…"
        outcome = nil
        Task {
            do {
                var flow = try await model.api.healthAction(id, action.id)
                if let url = flow.authorizationURL.flatMap(URL.init(string:)), flow.status != "error" {
                    openURL(url)
                    busy = "Waiting for you to finish signing in…"
                }
                flowID = flow.flowID
                let started = Date()
                while let fid = flow.flowID, !flow.settled, Date().timeIntervalSince(started) < 360, flowID != nil {
                    try await Task.sleep(for: .seconds(2))
                    flow = try await model.api.healthFlow(fid)
                }
                flowID = nil
                switch flow.status {
                case "done": outcome = flow.message ?? "Done."
                case "cancelled": outcome = "Cancelled."
                case "error": outcome = "Failed: \(flow.error ?? "unknown error")"
                default: outcome = "Timed out waiting for the sign-in to finish."
                }
                await model.load()
                if action.id == "remove", flow.status == "done" { dismiss() }
            } catch {
                flowID = nil
                outcome = "Failed: \(error.localizedDescription)"
            }
            busy = nil
        }
    }
}

private struct StorageSettings: View {
    let model: SettingsModel
    @State private var policy: StorageReport.Policy?
    @State private var busy: String?
    @State private var outcome: String?
    @State private var purging: (key: String, name: String)?
    @State private var purgeDays = "90"
    @State private var confirmPurge = false

    private static let labels: [(key: String, name: String, hint: String, sweepable: Bool)] = [
        ("capture_audio", "Meeting audio", "Raw recordings. The transcript stays when these go.", true),
        ("capture_text", "Meeting transcripts", "Transcripts and manifests. Never swept.", false),
        ("uploads", "Attachments", "Files you sent in chats.", true),
        ("logs", "Logs", "Diagnostics.", false),
        ("other", "Everything else", "Settings, pins, docs, indexes.", false),
    ]

    var body: some View {
        List {
            if let storage = model.storage {
                Section {
                    LabeledContent("Total", value: Format.bytes(storage.totalBytes))
                    if let free = storage.disk?.free, let size = storage.disk?.size, size > 0 {
                        VStack(alignment: .leading, spacing: Theme.Space.xs) {
                            LabeledContent("Disk", value: "\(Format.bytes(free)) free of \(Format.bytes(size))")
                            ProgressView(value: (size - free) / size).tint(Theme.Colors.accent)
                        }
                    }
                } footer: { Text(dueText(storage)) }
                Section("What's stored") {
                    ForEach(Self.labels, id: \.key) { label in
                        let c = storage.categories[label.key]
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Text(label.name)
                                Spacer()
                                Text(Format.bytes(c?.bytes ?? 0)).foregroundStyle(Theme.Colors.textSecondary).monospacedDigit()
                            }
                            Text(label.hint + (c.flatMap(\.oldest).map { " Oldest " + Date(timeIntervalSince1970: $0 / 1000).formatted(.relative(presentation: .named)) + "." } ?? ""))
                                .font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                        }
                        .swipeActions {
                            if label.sweepable, (c?.bytes ?? 0) > 0 {
                                Button("Purge…", role: .destructive) { purging = (label.key, label.name); purgeDays = "90" }
                            }
                        }
                    }
                }
                if policy != nil { policySection }
                Section {
                    Button(busy ?? "Sweep now") { sweep() }.disabled(busy != nil)
                    Menu("Purge older than…") {
                        ForEach(Self.labels.filter(\.sweepable), id: \.key) { label in
                            Button(label.name) { purging = (label.key, label.name); purgeDays = "90" }
                        }
                    }
                    .disabled(busy != nil)
                } footer: {
                    Text(outcome ?? lastSweepText(storage))
                }
                let backups = model.health.flatMap { $0.checks(prefix: "backup_") }
                if !backups.isEmpty {
                    Section("Backups") {
                        ForEach(backups, id: \.self) { check in
                            HStack(alignment: .top) {
                                Circle().fill(HealthStyle.color(check.status)).frame(width: 8, height: 8).padding(.top, 6)
                                Text(check.detail).font(Theme.Fonts.small)
                            }
                        }
                    }
                }
            } else {
                Section { HStack { ProgressView(); Text("Measuring…").foregroundStyle(Theme.Colors.textSecondary) } }
            }
        }
        .settingsListStyle()
        .navigationTitle("Storage")
        .refreshable { await model.load() }
        .onAppear { policy = model.storage?.policy }
        .onChange(of: model.storage) { policy = model.storage?.policy }
        .alert("Purge \(purging?.name.lowercased() ?? "")", isPresented: Binding(get: { purging != nil && !confirmPurge }, set: { if !$0, !confirmPurge { purging = nil } })) {
            TextField("Days", text: $purgeDays).keyboardType(.numberPad)
            Button("Continue") { confirmPurge = true }
            Button("Cancel", role: .cancel) { purging = nil }
        } message: { Text("Delete files older than how many days? 0 deletes everything in this category.") }
        .onChange(of: confirmPurge) { _, shown in if !shown { purging = nil } }
        .confirmationDialog(purgeQuestion, isPresented: $confirmPurge, titleVisibility: .visible) {
            Button("Purge", role: .destructive) { purge() }
            Button("Cancel", role: .cancel) { purging = nil }
        }
    }

    private var purgeQuestion: String {
        let days = max(0, Int(purgeDays) ?? 0)
        let span = "older than \(days) day\(days == 1 ? "" : "s")"
        return purging?.key == "capture_audio"
            ? "Delete raw audio for every finished meeting \(span)? Transcripts stay. This can't be undone."
            : "Delete attachment files \(span)? The chat keeps a \"no longer stored\" chip for each. This can't be undone."
    }

    @ViewBuilder private var policySection: some View {
        Section {
            Toggle("Sweep daily", isOn: binding(\.autoSweep))
            number("Keep meeting audio for", \.captureAudioTtlDays, unit: "days")
            number("Keep attachments for", \.uploadsTtlDays, unit: "days")
            number("Ceiling for audio + attachments", \.maxTotalMb, unit: "MB")
        } header: { Text("Automatic cleanup") } footer: {
            Text("0 days keeps files forever; a 0 MB ceiling means none. Past the ceiling the oldest go first, whatever their age. Transcripts are never touched.")
        }
    }

    private func binding(_ key: WritableKeyPath<StorageReport.Policy, Bool>) -> Binding<Bool> {
        Binding(get: { policy?[keyPath: key] ?? false }, set: { policy?[keyPath: key] = $0; savePolicy() })
    }

    private func number(_ title: String, _ key: WritableKeyPath<StorageReport.Policy, Double>, unit: String) -> some View {
        LabeledContent(title) {
            HStack(spacing: 4) {
                TextField("0", value: Binding(get: { policy?[keyPath: key] ?? 0 }, set: { policy?[keyPath: key] = max(0, $0.rounded()) }), format: .number)
                    .keyboardType(.numberPad).multilineTextAlignment(.trailing).frame(maxWidth: 90)
                    .onSubmit(savePolicy)
                Text(unit).foregroundStyle(Theme.Colors.textSecondary)
            }
        }
        .onChange(of: policy?[keyPath: key]) { _, _ in savePolicySoon() }
    }

    @State private var saveTask: Task<Void, Never>?
    private func savePolicySoon() {
        saveTask?.cancel()
        saveTask = Task { try? await Task.sleep(for: .seconds(1.2)); if !Task.isCancelled { savePolicy() } }
    }

    private func savePolicy() {
        guard let policy, policy != model.storage?.policy else { return }
        Task {
            do { try await model.api.setStoragePolicy(policy); model.storage?.policy = policy; outcome = "Cleanup policy saved." }
            catch { outcome = "Couldn't save the policy: \(error.localizedDescription)" }
        }
    }

    private func sweep() {
        busy = "Sweeping…"
        Task {
            do { let freed = try await model.api.sweepStorage(); outcome = "Swept: freed \(Format.bytes(freed))." } catch { outcome = "Sweep failed: \(error.localizedDescription)" }
            await model.load()
            busy = nil
        }
    }

    private func purge() {
        guard let target = purging else { return }
        let days = max(0, Int(purgeDays) ?? 0)
        purging = nil
        busy = "Purging…"
        Task {
            do { let freed = try await model.api.purgeStorage(category: target.key, olderThanDays: days); outcome = "Freed \(Format.bytes(freed))." }
            catch { outcome = "Purge failed: \(error.localizedDescription)" }
            await model.load()
            busy = nil
        }
    }

    private func dueText(_ r: StorageReport) -> String {
        guard let due = r.due, (due.bytes ?? 0) > 0 else { return "Nothing is due for cleanup under the current policy." }
        return "The next sweep will free \(Format.bytes(due.bytes ?? 0)): \(Int(due.captures ?? 0)) meetings' audio, \(Int(due.uploads ?? 0)) attachment batches."
    }

    private func lastSweepText(_ r: StorageReport) -> String {
        guard let sweep = r.lastSweep, let ranAt = sweep.ranAt else { return "Parley's own data folder on the server." }
        let when = Date(timeIntervalSince1970: ranAt / 1000).formatted(.relative(presentation: .named))
        return "Last sweep \(when): freed \(Format.bytes(sweep.bytesFreed ?? 0))" + ((sweep.errors ?? []).isEmpty ? "." : ", \((sweep.errors ?? []).count) errors.")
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
                NavigationLink {
                    StringListEditor(def: def, save: save)
                } label: {
                    LabeledContent(def.title, value: def.value.strings.isEmpty ? "None" : "\(def.value.strings.count)")
                }
                .disabled(def.readonly == true)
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

/// Settings › Meetings: defaults for the next recording made on this phone (per device, as on the web).
private struct MeetingsSettings: View {
    let model: SettingsModel
    @AppStorage(AdvancedSettings.key) private var advanced = false
    @AppStorage(MeetingDefaults.diarizeKey) private var diarize = true
    @AppStorage(MeetingDefaults.autoIngestKey) private var autoIngest = true

    var body: some View {
        List {
            Section {
                // Same synced key as the meeting start menu's Agent choice (MeetingsScreen); saves on change.
                MenuChoiceRow(title: "Agent speaks", symbol: "person.badge.plus", selection: Binding(
                    get: { model.string("meetingAgentSpeak", "addressed") },
                    set: { mode in
                        model.setPref("meetingAgentSpeak", mode)
                        NotificationCenter.default.post(name: LiveAgentProfile.changed, object: ["meetingAgentSpeak": mode])
                    }), options: [
                    MenuOption(value: "addressed", title: "When addressed", detail: "Speaks only when someone says its name or asks it directly."),
                    MenuOption(value: "free", title: "Freely", detail: "May speak whenever it has something useful."),
                ])
            } footer: { Text("Choose when the agent talks during a meeting. Freely lets it decide for itself when to join the discussion.") }
            if advanced {
            Section {
                Toggle(isOn: $diarize) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Speaker labels")
                        Text("Identify speakers when the recording stops (adds a full-audio pass).").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                    }
                }
                Toggle(isOn: $autoIngest) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Auto-ingest")
                        Text("Hand the transcript to the agent when the recording stops.").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                    }
                }
            } footer: { Text("Used for the next meeting you start on this phone.") }
            }
        }
        .settingsListStyle()
        .navigationTitle("Meetings")
    }
}

/// Add an integration from the agent's catalog: pick one, fill in what it needs (an API key…), add, and follow
/// the install. Ones that sign in with the provider open Connect from their own screen afterwards.
private struct CatalogScreen: View {
    let model: SettingsModel
    @State private var entries: [CatalogEntry]?
    @State private var failure: String?
    @State private var search = ""

    var body: some View {
        List {
            if let entries {
                let q = search.trimmingCharacters(in: .whitespaces)
                let shown = entries.filter { q.isEmpty || $0.name.localizedCaseInsensitiveContains(q) || ($0.description ?? "").localizedCaseInsensitiveContains(q) }
                ForEach(shown) { entry in
                    NavigationLink { CatalogAddScreen(model: model, entry: entry) } label: {
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: Theme.Space.sm) {
                                Text(entry.name)
                                if entry.installed == true { Text("Added").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.accent) }
                            }
                            if let d = entry.description { Text(d).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary).lineLimit(2) }
                        }
                    }
                }
            } else if let failure {
                Text(failure).foregroundStyle(Theme.Colors.danger)
            } else {
                HStack { ProgressView(); Text("Loading…").foregroundStyle(Theme.Colors.textSecondary) }
            }
        }
        .settingsListStyle()
        .navigationTitle("Add integration")
        .searchable(text: $search, prompt: "Search the catalog")
        .task {
            do { entries = try await model.api.healthCatalog() ?? []; if entries?.isEmpty == true { failure = "This agent has no catalog to add from." ; entries = nil } }
            catch { failure = "Couldn't load the catalog: \(error.localizedDescription)" }
        }
    }
}

private struct CatalogAddScreen: View {
    let model: SettingsModel
    let entry: CatalogEntry
    @State private var values: [String: String] = [:]
    @State private var busy: String?
    @State private var outcome: String?
    @Environment(\.openURL) private var openURL

    private var ready: Bool { (entry.fields ?? []).allSatisfy { $0.required != true || !(values[$0.id] ?? "").trimmingCharacters(in: .whitespaces).isEmpty } }

    var body: some View {
        List {
            Section {
                if let d = entry.description { Text(d) }
                LabeledContent("Kind", value: entry.kind == "mcp" ? "MCP server" : entry.kind.capitalized)
                LabeledContent("Sign-in", value: entry.setup == "oauth" ? "With the provider, after adding" : entry.setup == "api-key" ? "API key" : "None")
                if let docs = entry.docsURL.flatMap(URL.init(string:)) { Button("Docs") { openURL(docs) } }
            }
            if let fields = entry.fields, !fields.isEmpty {
                Section("Details") {
                    ForEach(fields, id: \.id) { field in
                        let binding = Binding(get: { values[field.id] ?? "" }, set: { values[field.id] = $0 })
                        Group {
                            if field.secret == true { SecureField(field.label + (field.required == true ? "" : " (optional)"), text: binding) }
                            else { TextField(field.label + (field.required == true ? "" : " (optional)"), text: binding) }
                        }
                        .autocorrectionDisabled().textInputAutocapitalization(.never)
                    }
                }
            }
            Section {
                Button(busy ?? (entry.installed == true ? "Add again" : "Add \(entry.name)")) { add() }.disabled(busy != nil || !ready)
            } footer: { if let outcome { Text(outcome) } }
        }
        .settingsListStyle()
        .navigationTitle(entry.name)
    }

    private func add() {
        busy = "Adding…"
        outcome = nil
        let env = values.filter { !$0.value.isEmpty }
        Task {
            do {
                var flow = try await model.api.addFromCatalog(entry.provider, env: env)
                if let url = flow.authorizationURL.flatMap(URL.init(string:)) { openURL(url) }
                let started = Date()
                while let fid = flow.flowID, !flow.settled, Date().timeIntervalSince(started) < 360 {
                    busy = flow.message ?? "Installing…"
                    try await Task.sleep(for: .seconds(2))
                    flow = try await model.api.healthFlow(fid)
                }
                switch flow.status {
                case "done": outcome = (flow.message ?? "\(entry.name) added.") + (entry.setup == "oauth" ? " Open it under Integrations and press Connect to sign in." : "")
                case "cancelled": outcome = "Cancelled."
                case "error": outcome = "Failed: \(flow.error ?? "unknown error")"
                default: outcome = flow.settled ? (flow.message ?? "Done.") : "Still installing; check Integrations in a minute."
                }
                await model.load()
            } catch {
                outcome = "Failed: \(error.localizedDescription)"
            }
            busy = nil
        }
    }
}

/// A list setting (e.g. the message filters, the OpenRouter filter): add with the field, swipe to remove; every
/// change is saved to the agent at once (2026-12-18: these showed as static text on the phone).
private struct StringListEditor: View {
    let def: SettingDef
    let save: (SettingDef, JSONValue) -> Void
    @State private var items: [String] = []
    @State private var newItem = ""

    var body: some View {
        List {
            Section {
                HStack {
                    TextField(def.placeholder ?? "Add", text: $newItem).autocorrectionDisabled().textInputAutocapitalization(.never).onSubmit(add)
                    Button("Add", action: add).disabled(newItem.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            } footer: {
                if let description = def.description, !description.isEmpty { Text(description) }
            }
            if !items.isEmpty {
                Section {
                    ForEach(items, id: \.self) { Text($0).font(.system(.body, design: .monospaced)) }
                        .onDelete { offsets in items.remove(atOffsets: offsets); commit() }
                } footer: { Text("Swipe to remove.") }
            }
        }
        .settingsListStyle()
        .navigationTitle(def.title)
        .onAppear { items = def.value.strings }
    }

    private func add() {
        let item = newItem.trimmingCharacters(in: .whitespaces)
        guard !item.isEmpty, !items.contains(item) else { return }
        items.append(item)
        newItem = ""
        commit()
    }

    private func commit() { save(def, .list(items.map { .string($0) })) }
}
