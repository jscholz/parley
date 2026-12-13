import Foundation
import QuartzCore

/// Says in the console when the app's main thread stops responding, and for how long. A freeze with no line from
/// here was not this app's code being busy (the system or the debugger was slow instead).
final class StallWatch: NSObject {
    static let shared = StallWatch()
    private var lastTick = CACurrentMediaTime()
    private var link: CADisplayLink?
    private let lock = NSLock()
    private var timer: DispatchSourceTimer?
    private var stalledSince: CFTimeInterval?
    /// What the app was last asked to do; set from the main thread, read when a stall is reported.
    private var note = "launch"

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
    }

    /// Label the work that is about to happen ("open chat", "keyboard"), so a stall can be attributed.
    func mark(_ what: String) {
        lock.lock(); note = what; lock.unlock()
    }

    @objc private func tick() {
        lock.lock(); lastTick = CACurrentMediaTime(); lock.unlock()
    }

    private func check() {
        lock.lock()
        let silent = CACurrentMediaTime() - lastTick
        let what = note
        let since = stalledSince
        lock.unlock()
        if silent > 0.5 {
            if since == nil {
                lock.lock(); stalledSince = CACurrentMediaTime() - silent; lock.unlock()
                print("[stall] main thread not responding (last: \(what))")
            }
        } else if let since {
            lock.lock(); stalledSince = nil; lock.unlock()
            print(String(format: "[stall] recovered after %.1f s (last: %@)", CACurrentMediaTime() - since, what))
        }
    }
}
