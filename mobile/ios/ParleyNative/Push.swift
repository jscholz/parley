import SwiftUI
import UIKit
import UserNotifications

/// Where a notification wants to take the app, and which chat is on screen (so a push for it stays quiet).
@MainActor @Observable
final class PushRouter {
    static let shared = PushRouter()
    /// Set when a notification is tapped; the shell opens that chat and clears it.
    var openChatID: String?
    /// The chat currently on screen, if any.
    var visibleChatID: String?
    /// "On", "Off", or why not: shown in More.
    private(set) var status = "Not set up"
    private(set) var token: String?

    /// Ask the user (once), register with Apple, and hand the device token to the Parley server.
    func enable() async {
        let center = UNUserNotificationCenter.current()
        let granted = (try? await center.requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        guard granted else {
            status = "Off (allow in Settings › Notifications)"
            return
        }
        status = "Registering…"
        UIApplication.shared.registerForRemoteNotifications()
    }

    func registered(token: String) {
        self.token = token
        Task { await subscribe() }
    }

    func failed(_ reason: String) {
        status = "Couldn't register: \(reason)"
    }

    /// Tell the server about this device. Repeated on every launch: the server keeps one row per token.
    func subscribe() async {
        guard let token, let base = URL(string: UserDefaults.standard.string(forKey: "serverURL") ?? "") else { return }
        let ok = await ParleyAPI(base: base).subscribePush(token: token, bundleID: Bundle.main.bundleIdentifier ?? "")
        status = ok ? "On" : "Couldn't reach the server"
    }
}

/// The parts of app life SwiftUI does not surface: the device token and notification delivery.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        // Approval notifications carry Allow / Deny. Allowing a command needs the phone unlocked; denying does not.
        let allow = UNNotificationAction(identifier: "ALLOW", title: "Allow once", options: [.authenticationRequired])
        let deny = UNNotificationAction(identifier: "DENY", title: "Deny", options: [.destructive])
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: "PARLEY_APPROVAL", actions: [allow, deny], intentIdentifiers: [], options: []),
        ])
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
        Task { @MainActor in PushRouter.shared.registered(token: hex) }
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        Task { @MainActor in PushRouter.shared.failed(error.localizedDescription) }
    }

    /// iOS wakes the app when meeting audio sent in the background has finished; the handler is kept and called
    /// once those results have been delivered.
    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String, completionHandler: @escaping () -> Void) {
        guard identifier == SegmentUploader.sessionIdentifier else { completionHandler(); return }
        SegmentUploader.shared.backgroundCompletionHandler = completionHandler
        SegmentUploader.shared.kick()
    }

    /// A push arrives while the app is open: show it, unless it is for the chat already on screen.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let chat = notification.request.content.userInfo["chat_id"] as? String
        let visible = await MainActor.run { PushRouter.shared.visibleChatID }
        if let chat, chat == visible { return [.badge] }
        return [.banner, .list, .sound, .badge]
    }

    /// A notification was tapped: open its chat. Or one of its buttons was: answer the approval without opening
    /// the app (the same as tapping it in the app: the answer is sent to the chat, the request marked resolved).
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let info = response.notification.request.content.userInfo
        guard let chat = info["chat_id"] as? String else { return }
        let action = response.actionIdentifier
        if action == "ALLOW" || action == "DENY",
           let base = URL(string: UserDefaults.standard.string(forKey: "serverURL") ?? ""), base.host != nil {
            let api = ParleyAPI(base: base)
            let answer: Approval.Answer = action == "ALLOW" ? .once : .deny
            let chatID = chat.contains(":") ? chat : "parley:" + chat
            try? await api.send(chat: chatID, text: answer.rawValue, messageID: TranscriptStore.mintMessageID())
            if let id = info["parley_id"] as? String { await api.resolveActivity(id, resolution: answer.resolution) }
            return
        }
        await MainActor.run { PushRouter.shared.openChatID = chat }
    }
}
