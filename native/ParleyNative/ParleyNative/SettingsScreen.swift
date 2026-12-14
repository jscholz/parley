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

/// Settings for the phone: the handful that matter here up front, then "Advanced" with every other row the agent
/// publishes. Rows come from the agent's settings schema, so a fork that adds a setting sees it here unchanged.
struct SettingsScreen: View {
    let api: ParleyAPI
    @AppStorage("serverURL") private var serverURL = ""
    @AppStorage(TextSize.key) private var textSize = 17.0
    @State private var rows: [SettingDef] = []
    @State private var health: [HealthItem] = []
    @State private var storage: StorageReport?
    @State private var keyterms: [String] = []
    @State private var keytermsStamp: Any?
    @State private var newTerm = ""
    @State private var note: String?
    @Environment(\.dismiss) private var dismiss

    private func row(_ id: String) -> SettingDef? { rows.first { $0.id == id } }
    private var upFront: Set<String> { ["model", "runtime_profile"] }
    private var advancedGroups: [(String, [SettingDef])] {
        let rest = rows.filter { !upFront.contains($0.id) }
        var order: [String] = []
        for r in rest { let g = r.group ?? r.category ?? "Other"; if !order.contains(g) { order.append(g) } }
        return order.map { g in (g, rest.filter { ($0.group ?? $0.category ?? "Other") == g }) }
    }

    var body: some View {
        List {
            if let note { Section { Text(note).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.danger) } }
            Section("Display") {
                VStack(alignment: .leading) {
                    Text("Text size").font(Theme.Fonts.small)
                    HStack {
                        Image(systemName: "textformat.size.smaller")
                        Slider(value: $textSize, in: TextSize.range, step: 1)
                        Image(systemName: "textformat.size.larger")
                    }
                    Text("The quick brown fox jumps over the lazy dog.").font(.system(size: textSize)).foregroundStyle(Theme.Colors.textSecondary)
                }
            }
            Section("Model") {
                if let model = row("model") { SettingRow(def: model, save: save) }
                if let profile = row("runtime_profile") { SettingRow(def: profile, save: save) }
            }
            Section {
                NavigationLink {
                    List {
                    Section {
                        ForEach(keyterms, id: \.self) { term in Text(term) }
                            .onDelete { offsets in keyterms.remove(atOffsets: offsets); saveKeyterms() }
                        HStack {
                            TextField("Add a name or term", text: $newTerm).autocorrectionDisabled().onSubmit(addTerm)
                            Button("Add", action: addTerm).disabled(newTerm.trimmingCharacters(in: .whitespaces).isEmpty)
                        }
                    } header: { Text("Dictation vocabulary") } footer: {
                        Text("Names and terms the transcriber should get right. Shared with the web app. Swipe to remove.")
                    }
                    }
                    .navigationTitle("Dictation vocabulary")
                    .navigationBarTitleDisplayMode(.inline)
                    .scrollContentBackground(.hidden)
                    .background(Theme.Colors.bg)
                    .tint(Theme.Colors.accent)
                } label: {
                    LabeledContent("Dictation vocabulary", value: keyterms.isEmpty ? "None" : "\(keyterms.count) terms")
                }
                LabeledContent("Notifications", value: PushRouter.shared.status)
                if PushRouter.shared.status != "On" { Button("Turn on notifications") { Task { await PushRouter.shared.enable() } } }
            if !health.isEmpty {
                let failing = health.filter { $0.worst != "OK" }.count
                NavigationLink {
                    List {
                    ForEach(health) { item in
                        HStack {
                            Circle().fill(item.worst == "OK" ? Theme.Colors.accent : item.worst == "FAIL" ? Theme.Colors.danger : Color.orange).frame(width: 8, height: 8)
                            Text(item.name).lineLimit(1)
                            Spacer()
                            Text(item.worst == "OK" ? "OK" : item.worst == "FAIL" ? "Failing" : "Warning").font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                        }
                    }
                    }
                    .navigationTitle("Integrations")
                    .navigationBarTitleDisplayMode(.inline)
                    .scrollContentBackground(.hidden)
                    .background(Theme.Colors.bg)
                } label: {
                    LabeledContent("Integrations", value: failing == 0 ? "All \(health.count) OK" : "\(failing) of \(health.count) need attention")
                }
            }
            }
            if let storage {
                Section {
                    LabeledContent("Meeting audio", value: Format.bytes(storage.categories["capture_audio"]?.bytes ?? 0))
                    LabeledContent("Transcripts", value: Format.bytes(storage.categories["capture_text"]?.bytes ?? 0))
                    LabeledContent("Uploads", value: Format.bytes(storage.categories["uploads"]?.bytes ?? 0))
                    LabeledContent("Total", value: Format.bytes(storage.totalBytes))
                    if let free = storage.disk?.free { LabeledContent("Free on the server", value: Format.bytes(free)) }
                } header: { Text("Storage") } footer: { Text("Parley's own data folder on the server.") }
            }
            let backups = health.flatMap { $0.checks(prefix: "backup_") }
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
            if !advancedGroups.isEmpty {
                Section {
                    NavigationLink("Advanced") {
                        List {
                            ForEach(advancedGroups, id: \.0) { group, defs in
                                Section(group) { ForEach(defs) { SettingRow(def: $0, save: save) } }
                            }
                        }
                        .navigationTitle("Advanced")
                        .navigationBarTitleDisplayMode(.inline)
                        .scrollContentBackground(.hidden)
                        .background(Theme.Colors.bg)
                        .tint(Theme.Colors.accent)
                    }
                } footer: { Text("Every other setting the agent publishes: memory, where models run, message filters.") }
            }
            Section("Server") {
                Text(URL(string: serverURL)?.host ?? serverURL).foregroundStyle(Theme.Colors.textSecondary)
                Button("Change server") { serverURL = ""; dismiss() }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.Colors.bg)
        .navigationTitle("Settings")
        .navigationBarTitleDisplayMode(.inline)
        .tint(Theme.Colors.accent)
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        async let schema = try? api.settingsSchema()
        async let checks = try? api.health()
        async let disk = try? api.storage()
        async let terms = try? api.keyterms()
        if let s = await schema { rows = s }
        if let h = await checks { health = h.sorted { ($0.worst == "OK" ? 1 : 0, $0.name) < ($1.worst == "OK" ? 1 : 0, $1.name) } }
        storage = await disk
        if let t = await terms { keyterms = t.terms; keytermsStamp = t.updatedAt }
    }

    /// Write one row; show the agent's version of it afterwards, or put the old value back if it refused.
    private func save(_ def: SettingDef, _ value: JSONValue) {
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

    private func addTerm() {
        let term = newTerm.trimmingCharacters(in: .whitespaces)
        guard !term.isEmpty, !keyterms.contains(term) else { return }
        keyterms.append(term)
        newTerm = ""
        saveKeyterms()
    }

    private func saveKeyterms() {
        let terms = keyterms, stamp = keytermsStamp
        Task {
            do {
                try await api.setKeyterms(terms, baseUpdatedAt: stamp)
                if let fresh = try? await api.keyterms() { keytermsStamp = fresh.updatedAt }
            } catch {
                note = "Couldn't save the vocabulary (changed on another device?). Pull to refresh."
            }
        }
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
