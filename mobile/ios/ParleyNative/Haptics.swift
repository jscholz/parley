import UIKit

/// Every vibration the app makes goes through here, so one switch (Settings › Display › Haptic feedback, on this
/// phone only) turns them all off (2026-12-18). iOS's own menu and picker haptics are the system's: Settings ›
/// Sounds & Haptics › System Haptics.
enum Haptics {
    static let key = "hapticFeedback"
    static var enabled: Bool { UserDefaults.standard.object(forKey: key) as? Bool ?? true }

    static func tap(_ style: UIImpactFeedbackGenerator.FeedbackStyle = .light) {
        guard enabled else { return }
        UIImpactFeedbackGenerator(style: style).impactOccurred()
    }

    static func success() {
        guard enabled else { return }
        UINotificationFeedbackGenerator().notificationOccurred(.success)
    }
}
