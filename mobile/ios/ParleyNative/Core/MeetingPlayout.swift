import Foundation

/// One producer (socket), one consumer (mixer). Time is measured in mono
/// samples, including silence. A pull is the only thing that advances time.
final class MeetingPlayout: @unchecked Sendable {
    struct Position {
        let id: UInt32
        let played, queued: Int
        let end: Double
        let ack: Bool
    }
    private final class Reply {
        let id: UInt32
        let ack: Bool
        // Render cursor and the last snapshot published to the socket.
        var rendered = 0, renderEnd = 0.0
        var played = 0, accepted = 0, reported = -1
        var queued: Int { accepted - played }
        var end = 0.0
        var ended = false
        init(_ id: UInt32, _ ack: Bool) { self.id = id; self.ack = ack }
    }
    private struct Frame {
        let reply: Reply
        let samples: [Float]
        var offset = 0
        var remaining: Int { samples.count - offset }
    }

    // The producer fills free slots. A nonblocking exchange publishes
    // them to the renderer and returns consumed slots to the producer.
    // A busy producer never prevents reading already published slots.
    private final class Slot { var frame: Frame? }
    private let lock = NSLock()
    private let gate = NSLock() // exclusive only for cuts and cap eviction
    private let ring: [Slot]
    private var tail = 0, occupied = 0, pending = 0, pendingSamples = 0
    private var tailEnded = false
    private var head = 0, count = 0, queued = 0
    private var current: Reply?
    private var replies = [Reply]()
    private var ids = MeetingReplies()
    private let prefill, timeout: Int
    private var clock = 0, first = 0
    // Only the render thread touches missed. Publish on the next successful pull.
    private var missed = 0
    private var contentionSamples = 0, unpublished = 0
    private var running = false
    private var lastEnded = true
    private var starvationCount = 0, loggedUnderruns = 0
    private(set) var underruns = 0, drops = 0
    private(set) var cancelledSamples = 0

    init(prefillMS: Int = 100, timeoutMS: Int = 160, capacity: Int = 500) {
        precondition(capacity >= 2)
        prefill = prefillMS * 24
        timeout = timeoutMS * 24
        ring = (0..<capacity).map { _ in Slot() }
    }

    func reset() {
        cut()
        lock.lock(); defer { lock.unlock() }
        replies.removeAll()
        ids = MeetingReplies()
    }

    func begin(_ id: UInt32, ack: Bool = false) {
        lock.lock(); defer { lock.unlock() }
        guard ids.begin(id) else { return }
        let reply = Reply(id, ack)
        replies.append(reply)
        current = reply
    }

    func finish(_ id: UInt32) {
        lock.lock(); defer { lock.unlock() }
        guard let current, current.id == id else { return }
        current.ended = true
        ids.interrupt()
        self.current = nil
    }

    func reject(_ reason: String) {
        lock.lock()
        drops += 1
        let n = drops
        lock.unlock()
        NSLog("meeting PCM dropped total=%d %@", n, reason)
    }

    func append(_ data: Data) {
        guard (6...964).contains(data.count), data.count.isMultiple(of: 2) else {
            return reject("size")
        }
        let samples = data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            stride(from: 4, to: bytes.count, by: 2).map {
                Float(Int16(littleEndian: bytes.loadUnaligned(fromByteOffset: $0, as: Int16.self))) / 32768
            }
        }
        lock.lock()
        guard let current, ids.accepts(data) else {
            lock.unlock()
            return reject("inactive id")
        }
        var dropped = false
        if occupied == ring.count {
            gate.lock()
            exchange()
            if count == ring.count {
                // Preserve the remainder of a partially rendered head.
                let victim = ring[head].frame!.offset == 0 ? head : (head + 1) % ring.count
                let old = ring[victim].frame!
                old.reply.accepted -= old.remaining
                queued -= old.remaining
                if victim != head { ring[victim].frame = ring[head].frame }
                head = (head + 1) % ring.count
                count -= 1
                occupied -= 1
                dropped = true
            }
            gate.unlock()
        }
        ring[tail].frame = Frame(reply: current, samples: samples)
        tail = (tail + 1) % ring.count
        pending += 1
        occupied += 1
        pendingSamples += samples.count
        current.accepted += samples.count
        lock.unlock()
        if dropped { reject("overrun, oldest whole frame") }
    }

    // Both locks held. Never mutate the array itself, only disjoint slots.
    private func exchange() {
        if queued == 0 && pending > 0 && !running { first = clock }
        underruns = starvationCount
        count += pending
        queued += pendingSamples
        occupied = count
        pending = 0
        pendingSamples = 0
        if count > 0 {
            tailEnded = ring[(head + count - 1) % ring.count].frame!.reply.ended
        } else if running && current == nil {
            lastEnded = true
        }
        for r in replies {
            r.played = r.rendered
            r.end = r.renderEnd
        }
    }

    /// nil means every id on this socket (local mute or reconnect).
    func cut(_ id: UInt32? = nil) {
        lock.lock()
        gate.lock()
        exchange()
        let before = queued
        if id == nil || current?.id == id {
            ids.interrupt()
            current = nil
        }
        var kept = 0
        for i in 0..<count {
            let frame = ring[(head + i) % ring.count].frame!
            if id == nil || frame.reply.id == id {
                frame.reply.accepted -= frame.remaining
                queued -= frame.remaining
            } else {
                let index = (head + kept) % ring.count
                ring[index].frame = frame
                kept += 1
            }
        }
        count = kept
        tail = (head + kept) % ring.count
        exchange()
        if queued == 0 { running = false }
        let removed = before - queued
        cancelledSamples += removed
        gate.unlock()
        lock.unlock()
        if removed > 0 { NSLog("meeting PCM cut id=%u samples=%d", id ?? 0, removed) }
    }

    /// Called on the render thread. No decode, logging, dispatch or buffer
    /// allocation here. Leave consumed slots for the producer to reclaim.
    func render(_ out: UnsafeMutableBufferPointer<Float>, at time: Double) {
        out.initialize(repeating: 0)
        // This engine also records. Never wait for the socket or telemetry
        // on its audio thread. Preserve every queued sample if preempted.
        guard gate.try() else {
            missed += out.count
            return
        }
        clock += missed
        unpublished += missed
        if lock.try() {
            contentionSamples += unpublished
            unpublished = 0
            exchange()
            lock.unlock()
        }
        missed = 0
        defer {
            clock += out.count
            if lock.try() { exchange(); lock.unlock() }
            gate.unlock()
        }
        var written = 0
        if !running {
            guard count > 0 else { return }
            if queued < prefill && !tailEnded {
                written = max(0, first + timeout - clock)
                if written >= out.count { return }
            }
            running = true
        }
        while written < out.count {
            guard count > 0 else {
                if !lastEnded { starvationCount += 1 }
                running = false
                return
            }
            let frame = ring[head].frame!
            let n = min(out.count - written, frame.remaining)
            frame.samples.withUnsafeBufferPointer {
                out.baseAddress!.advanced(by: written).update(from: $0.baseAddress!.advanced(by: frame.offset), count: n)
            }
            written += n
            queued -= n
            frame.reply.rendered += n
            frame.reply.renderEnd = time + Double(written) / 24000
            lastEnded = count == 1 && tailEnded
            if n == frame.remaining {
                head = (head + 1) % ring.count
                count -= 1
            } else {
                ring[head].frame!.offset += n
            }
        }
    }

    func positions() -> [Position] {
        lock.lock()
        let starved = underruns - loggedUnderruns
        loggedUnderruns = underruns
        let delayed = contentionSamples
        contentionSamples = 0
        var result = [Position]()
        for r in replies {
            let due = r.played != r.reported && (r.queued == 0 || r.played - r.reported >= 4800)
            result.append(Position(id: r.id, played: r.played, queued: r.queued, end: r.end, ack: r.ack && due))
            if due { r.reported = r.played }
        }
        replies.removeAll { $0 !== current && $0.queued == 0 }
        lock.unlock()
        if starved > 0 { NSLog("meeting PCM underruns=%d", starved) }
        if delayed > 0 { NSLog("meeting PCM render contention: %d silence samples", delayed) }
        return result
    }
}

#if canImport(AVFAudio)
import AVFAudio

extension MeetingPlayout {
    static let format = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!

    func source() -> AVAudioSourceNode {
        // VERIFY-COMPILE: Check source timestamp and mono buffer layout on device and in manual rendering.
        AVAudioSourceNode(format: Self.format) { [self] _, timestamp, frames, buffers in
            guard let data = buffers.pointee.mBuffers.mData else { return -1 }
            let output = UnsafeMutableBufferPointer(start: data.assumingMemoryBound(to: Float.self), count: Int(frames))
            render(output, at: AVAudioTime.seconds(forHostTime: timestamp.pointee.mHostTime))
            return 0
        }
    }
}
#endif
