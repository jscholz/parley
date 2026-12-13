import Foundation
import QuartzCore
import UIKit

/// Notices when the app's main thread stops responding, and for how long. Each stall is printed in the console and
/// sent to the Parley server's debug log with the last few things the app was doing (keyboard events included), so
/// a freeze can be diagnosed afterwards without Xcode attached. A freeze with no report was not this app's main
/// thread being busy.
final class StallWatch: NSObject {
    static let shared = StallWatch()
    private var lastTick = CACurrentMediaTime()
    private var link: CADisplayLink?
    private let lock = NSLock()
    private var timer: DispatchSourceTimer?
    private var stalledSince: CFTimeInterval?
    /// The last things the app was asked to do, newest last: (when, what).
    private var trail: [(Date, String)] = []
    private var server: URL?
    private let run = String(UUID().uuidString.prefix(6)).lowercased()

    func start() {
        guard link == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        self.link = link
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "parley.stallwatch", qos: .utility))
        timer.schedule(deadline: .now() + 1, repeating: .milliseconds(250))
        timer.setEventHandler { [weak self] in self?.check() }
        timer.resume()
        self.timer = timer
        let center = NotificationCenter.default
        for (name, label) in [
            (UIResponder.keyboardWillShowNotification, "keyboard will show"), (UIResponder.keyboardDidShowNotification, "keyboard did show"),
            (UIResponder.keyboardWillHideNotification, "keyboard will hide"), (UIApplication.didBecomeActiveNotification, "app active"),
            (UIApplication.willResignActiveNotification, "app inactive"), (UITextField.textDidBeginEditingNotification, "text field began editing"),
            (UITextView.textDidBeginEditingNotification, "text view began editing"),
        ] {
            center.addObserver(forName: name, object: nil, queue: nil) { [weak self] _ in
                self?.mark(label)
                if label == "app active" { self?.tick() }      // start counting afresh on return
            }
        }
    }

    /// Where stall reports go (the Parley server). Set once the server address is known.
    func report(to base: URL) {
        lock.lock(); server = base; lock.unlock()
    }

    /// Label what the app is about to do or has just seen, so a stall can be attributed.
    func mark(_ what: String) {
        lock.lock()
        trail.append((Date(), what))
        if trail.count > 12 { trail.removeFirst(trail.count - 12) }
        lock.unlock()
    }

    @objc private func tick() {
        lock.lock(); lastTick = CACurrentMediaTime(); lock.unlock()
    }

    private func check() {
        // The screen does not refresh while the app is in the background or behind a system sheet; that is not a stall.
        lock.lock()
        let inactive = trail.last(where: { $0.1 == "app active" || $0.1 == "app inactive" })?.1 == "app inactive"
        if inactive { lastTick = CACurrentMediaTime(); stalledSince = nil }
        lock.unlock()
        if inactive { return }
        lock.lock()
        let silent = CACurrentMediaTime() - lastTick
        let since = stalledSince
        lock.unlock()
        if silent > 0.5 {
            if since == nil {
                lock.lock(); stalledSince = CACurrentMediaTime() - silent; let last = trail.last?.1 ?? "launch"; lock.unlock()
                print("[stall] main thread not responding (last: \(last))")
            }
        } else if let since {
            lock.lock()
            stalledSince = nil
            let seconds = CACurrentMediaTime() - since
            let ended = Date()
            let started = ended.addingTimeInterval(-seconds)
            let events = trail.map { ["at": String(format: "%+.1f", $0.0.timeIntervalSince(started)), "what": $0.1] }
            let base = server
            lock.unlock()
            print(String(format: "[stall] recovered after %.1f s", seconds))
            send(seconds: seconds, started: started, events: events, to: base)
        }
    }

    /// One line in the server's debug log: how long, when, and the trail of events with their offset from the start
    /// of the stall (negative = before it began).
    private func send(seconds: Double, started: Date, events: [[String: String]], to base: URL?) {
        guard let base, seconds >= 1 else { return }
        let iso = ISO8601DateFormatter()
        let record: [String: Any] = [
            "kind": "native-stall", "at": iso.string(from: started), "seconds": (seconds * 10).rounded() / 10, "trail": events,
            "build": Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?",
            "debugger": isDebuggerAttached(), "os": UIDevice.current.systemVersion,
        ]
        guard let line = try? JSONSerialization.data(withJSONObject: record), let text = String(data: line, encoding: .utf8) else { return }
        let day = iso.string(from: started).prefix(10)
        var request = URLRequest(url: base.appendingPathComponent("api/debug/logs"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["sid": "perf-\(day)-native\(run)", "lines": [text + "\n"]])
        URLSession.shared.dataTask(with: request).resume()
    }

    /// True when Xcode (or another debugger) is attached, which by itself makes the keyboard slow to appear.
    private func isDebuggerAttached() -> Bool {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, UInt32(mib.count), &info, &size, nil, 0) == 0 else { return false }
        return (info.kp_proc.p_flag & P_TRACED) != 0
    }
}
