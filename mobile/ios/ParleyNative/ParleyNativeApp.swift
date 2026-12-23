import SwiftUI

@main
struct ParleyNativeApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    /// Settings › Display › Appearance ("" = match the system). `-appearance dark|light` on launch also sets it.
    @AppStorage("appearance") private var appearance = ""
    init() { StallWatch.shared.start() }

    @ViewBuilder private var root: some View {
        #if DEBUG
        if let gallery = UIGallery.requested { gallery } else { RootView() }
        #else
        RootView()
        #endif
    }

    var body: some Scene {
        WindowGroup {
            root
                .tint(Theme.Colors.accent)
                .preferredColorScheme(["dark": ColorScheme.dark, "light": ColorScheme.light][appearance])
        }
    }
}

/// Where the Parley server lives. Asked once, kept in UserDefaults (`-serverURL <url>` on launch also sets it).
struct RootView: View {
    @AppStorage("serverURL") private var serverURL = ""

    var body: some View {
        if let url = URL(string: serverURL), url.scheme != nil, url.host != nil {
            AppShell(api: ParleyAPI(base: url))
        } else {
            ServerSetupView()
        }
    }
}

struct ServerSetupView: View {
    @AppStorage("serverURL") private var serverURL = ""
    @State private var draft = "https://"

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("https://host:3001", text: $draft)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                } header: {
                    Text("Parley server")
                } footer: {
                    Text("The same address the Parley app uses.")
                }
                Button("Connect") { serverURL = draft.trimmingCharacters(in: .whitespacesAndNewlines) }
                    .disabled(URL(string: draft)?.host == nil)
            }
            .navigationTitle("Parley")
        }
    }
}
