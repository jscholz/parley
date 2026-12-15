import SwiftUI

/// Settings › Memory files: what the agent keeps between chats (for hermes MEMORY.md and USER.md). Each opens to
/// the same viewer and plain-text editor as a skill's SKILL.md. Same screen as the web app's.
struct MemoryFilesScreen: View {
    let api: ParleyAPI
    @State private var files: [AgentFile]?
    @State private var missing = false
    @State private var failure: String?

    var body: some View {
        List {
            Section {
                if let files {
                    ForEach(files, id: \.self) { file in
                        NavigationLink { AgentFileScreen(api: api, kind: "memory", id: file.id ?? "", title: file.title) } label: {
                            VStack(alignment: .leading, spacing: 3) {
                                Text(file.title)
                                Text(subtitle(file)).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary)
                            }
                            .padding(.vertical, 2)
                        }
                    }
                } else if missing {
                    Text("This agent has no memory files to show.").foregroundStyle(Theme.Colors.textSecondary)
                } else if let failure {
                    Text(failure).foregroundStyle(Theme.Colors.danger)
                } else {
                    HStack { ProgressView(); Text("Loading…").foregroundStyle(Theme.Colors.textSecondary) }
                }
            } footer: {
                Text("What the agent keeps between chats. It edits these files itself as it learns; you can read and correct them here.")
            }
        }
        .scrollContentBackground(.hidden)
        .background(Theme.Colors.bg)
        .navigationTitle("Memory files")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        do {
            if let list = try await api.memoryFiles() { files = list } else { missing = true }
        } catch {
            if files == nil { failure = "Couldn't load memory: \(error.localizedDescription)" }
        }
    }

    private func subtitle(_ f: AgentFile) -> String {
        if f.exists == false { return "\(f.name ?? "") · not written yet" }
        var bits = [f.name ?? ""]
        if let count = f.charCount {
            bits.append(f.charLimit.map { "\(count.formatted()) of \($0.formatted()) characters" } ?? "\(count.formatted()) characters")
        }
        if let date = f.modified { bits.append("changed " + date.formatted(.relative(presentation: .named))) }
        return bits.filter { !$0.isEmpty }.joined(separator: " · ")
    }
}

/// One of the agent's text files, read as formatted text, with a plain-text editor when the agent allows it.
/// A save is a compare-and-swap on the hash the file came with: if the agent (or another device) changed it in
/// between, the save is refused and the edit is kept until the user reloads. Unsaved edits are never dropped
/// without asking.
struct AgentFileScreen: View {
    let api: ParleyAPI
    /// "memory" or "skill"
    let kind: String
    let id: String
    let title: String

    @State private var file: AgentFile?
    @State private var failure: String?
    @State private var editing = false
    @State private var draft = ""
    @State private var saving = false
    @State private var conflict = false
    @State private var status: String?
    @State private var confirmDiscard = false
    @FocusState private var editorFocused: Bool
    @Environment(\.dismiss) private var dismiss

    private var dirty: Bool { editing && draft != (file?.content ?? "") }

    var body: some View {
        Group {
            if let file {
                if editing { editor(file) } else { viewer(file) }
            } else if let failure {
                ContentUnavailableView("Couldn't open \(title)", systemImage: "doc.questionmark", description: Text(failure))
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .background(Theme.Colors.bg)
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(dirty)
        .toolbar {
            if editing {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { if dirty { confirmDiscard = true } else { editing = false } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if conflict {
                        Button("Reload") { Task { await reload() } }
                    } else {
                        Button(saving ? "Saving…" : "Save") { Task { await save() } }.disabled(!dirty || saving).fontWeight(.semibold)
                    }
                }
            } else if file?.editable == true {
                ToolbarItem(placement: .primaryAction) {
                    Button("Edit") { draft = file?.content ?? ""; status = nil; conflict = false; editing = true; editorFocused = true }
                }
            }
        }
        .confirmationDialog("Discard your changes?", isPresented: $confirmDiscard, titleVisibility: .visible) {
            Button("Discard changes", role: .destructive) { editing = false; conflict = false }
            Button("Keep editing", role: .cancel) {}
        } message: { Text("Your edits to this file have not been saved.") }
        .tint(Theme.Colors.accent)
        .task { if file == nil { await reload() } }
    }

    private func viewer(_ file: AgentFile) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Theme.Space.md) {
                header(file)
                if let content = file.content, !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    if kind == "skill" {
                        let (front, body) = Self.splitFrontmatter(content)
                        if let front {
                            Text(front).font(.system(.caption, design: .monospaced)).foregroundStyle(Theme.Colors.textSecondary)
                                .padding(Theme.Space.md).frame(maxWidth: .infinity, alignment: .leading)
                                .background(Theme.Colors.surfaceRaised, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
                        }
                        Text(Self.markdown(body)).font(Theme.Fonts.body).textSelection(.enabled)
                    } else {
                        Text(content).font(Theme.Fonts.body).textSelection(.enabled)
                    }
                } else {
                    Text("This file is empty.").foregroundStyle(Theme.Colors.textSecondary)
                }
            }
            .padding(Theme.Space.lg)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .refreshable { await reload() }
    }

    private func editor(_ file: AgentFile) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.sm) {
            if let budget = budget(draft) {
                Text(budget.text).font(Theme.Fonts.caption).foregroundStyle(budget.over ? Theme.Colors.danger : Theme.Colors.textSecondary)
            }
            if let status { Text(status).font(Theme.Fonts.caption).foregroundStyle(conflict ? Theme.Colors.danger : Theme.Colors.textSecondary) }
            TextEditor(text: $draft)
                .font(.system(.callout, design: .monospaced))
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .scrollContentBackground(.hidden)
                .padding(Theme.Space.sm)
                .background(Theme.Colors.surface, in: RoundedRectangle(cornerRadius: Theme.Radius.control))
                .focused($editorFocused)
        }
        .padding(Theme.Space.lg)
    }

    private func header(_ file: AgentFile) -> some View {
        VStack(alignment: .leading, spacing: Theme.Space.xs) {
            HStack(spacing: Theme.Space.sm) {
                if kind == "skill", let tag = Skill(name: "", description: "", category: "", enabled: true, source: file.source, editable: nil).sourceLabel {
                    tagView(tag)
                }
                if file.editable == false { tagView("Read-only") }
            }
            if let description = file.description, !description.isEmpty { Text(description).font(Theme.Fonts.small) }
            let meta = [file.path, file.modified.map { "changed " + $0.formatted(.relative(presentation: .named)) }].compactMap { $0 }
            if !meta.isEmpty { Text(meta.joined(separator: " · ")).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary) }
            if file.editable == false, let reason = file.readOnlyReason { Text(reason).font(Theme.Fonts.caption).foregroundStyle(Theme.Colors.textSecondary) }
            if let budget = budget(file.content ?? "") {
                Text(budget.text).font(Theme.Fonts.caption).foregroundStyle(budget.over ? Theme.Colors.danger : Theme.Colors.textSecondary)
            }
        }
    }

    private func tagView(_ text: String) -> some View {
        Text(text).font(Theme.Fonts.caption.weight(.medium)).foregroundStyle(Theme.Colors.textSecondary)
            .padding(.horizontal, Theme.Space.sm).padding(.vertical, 2)
            .background(Theme.Colors.surfaceRaised, in: Capsule())
    }

    private func budget(_ text: String) -> (text: String, over: Bool)? {
        guard kind == "memory", let limit = file?.charLimit else { return nil }
        let used = AgentFile.memoryChars(text)
        let over = used > limit
        return ("\(used.formatted()) of \(limit.formatted()) characters" + (over ? " — over the limit: the agent can't add to this file until it is shorter" : ""), over)
    }

    private func reload() async {
        do {
            file = try await api.agentFile(kind: kind, id: id)
            if editing, conflict { draft = file?.content ?? draft; conflict = false; status = "Reloaded the current version. Your edit was replaced by it." }
        } catch {
            failure = error.localizedDescription
        }
    }

    private func save() async {
        guard let file, let hash = file.hash, dirty else { return }
        saving = true
        status = nil
        do {
            self.file = try await api.saveAgentFile(kind: kind, id: id, content: draft, baseHash: hash)
            if self.file?.content == nil { self.file = try? await api.agentFile(kind: kind, id: id) }
            editing = false
            status = nil
        } catch ParleyAPI.SaveFileError.changedMeanwhile {
            conflict = true
            status = "This file changed since you opened it (the agent may have written to it). Copy your edit if you need it, then Reload."
        } catch ParleyAPI.SaveFileError.readOnly {
            status = "The agent doesn't allow editing this file."
        } catch {
            status = "Couldn't save: \(error.localizedDescription)"
        }
        saving = false
    }

    /// A skill file's YAML header (between the first two "---" lines) and the rest.
    static func splitFrontmatter(_ text: String) -> (String?, String) {
        guard text.hasPrefix("---\n"), let end = text.range(of: "\n---", range: text.index(text.startIndex, offsetBy: 4)..<text.endIndex) else { return (nil, text) }
        let front = String(text[text.index(text.startIndex, offsetBy: 4)..<end.lowerBound])
        let rest = text[end.upperBound...].drop { $0 == "\n" || $0 == "-" }
        return (front, String(rest))
    }

    static func markdown(_ text: String) -> AttributedString {
        (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(text)
    }
}
