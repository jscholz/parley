import SwiftUI

struct ChatListView: View {
    let api: ParleyAPI
    @State private var store = ChatListStore()
    @State private var hub = LiveHub()
    @State private var search = ""
    @State private var path: [ChatSummary] = []
    @AppStorage("serverURL") private var serverURL = ""

    private var visible: [ChatSummary] {
        let q = search.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return store.chats }
        return store.chats.filter { $0.displayTitle.localizedCaseInsensitiveContains(q) }
    }

    var body: some View {
        NavigationStack(path: $path) {
            List(visible) { chat in
                NavigationLink(value: chat) { ChatRow(chat: chat) }
            }
            .listStyle(.plain)
            .navigationTitle("Chats")
            .navigationDestination(for: ChatSummary.self) { chat in
                TranscriptView(api: api, chat: chat, hub: hub)
            }
            .searchable(text: $search)
            .refreshable { await store.refresh(api: api) }
            .overlay {
                if store.chats.isEmpty {
                    if let error = store.error {
                        ContentUnavailableView("Can't reach Parley", systemImage: "wifi.slash", description: Text(error))
                    } else if store.loadedOnce {
                        ContentUnavailableView("No chats yet", systemImage: "bubble.left")
                    } else {
                        ProgressView()
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Menu {
                        Button("Change server", systemImage: "server.rack") { serverURL = "" }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                }
            }
            .task {
                hub.start(api: api) { [store, api] in Task { await store.refresh(api: api) } }
                await store.refresh(api: api)
                // Test hook: `-openChat <n>` on launch opens the n-th chat, so a build can be checked without taps.
                if let n = UserDefaults.standard.object(forKey: "openChat") as? Int ?? Int(UserDefaults.standard.string(forKey: "openChat") ?? ""),
                   path.isEmpty, store.chats.indices.contains(n) {
                    path = [store.chats[n]]
                }
            }
        }
    }
}

private struct ChatRow: View {
    let chat: ChatSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline) {
                Text(chat.displayTitle).font(.body.weight(.medium)).lineLimit(1)
                Spacer(minLength: 8)
                if let date = chat.lastActive {
                    Text(date, format: .relative(presentation: .numeric, unitsStyle: .abbreviated))
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            if let first = chat.firstUserMessage, !first.isEmpty, chat.title?.isEmpty == false {
                Text(first).font(.subheadline).foregroundStyle(.secondary).lineLimit(1)
            }
        }
        .padding(.vertical, 2)
    }
}
