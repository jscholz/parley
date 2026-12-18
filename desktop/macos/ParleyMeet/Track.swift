import AVFoundation
import Foundation

/// One source's audio on disk, exactly as captured, plus what is needed to line it up with the other
/// source later: every (re)start opens a new part file stamped with the host-clock time of its first frame.
final class Track {
    struct Part: Codable {
        var file: String
        var sampleRate: Double
        var channels: Int
        var interleaved: Bool
        var device: String
        /// Host-clock seconds of the first and last captured frame.
        var firstHost: Double = 0
        var lastHost: Double = 0
        var frames: Int64 = 0
        /// Jumps of more than 20 ms between where a block should have started and where it did.
        var discontinuities: Int = 0
        var largestGapMs: Double = 0
        /// True while every sample so far was exactly zero (permission refused looks like this, so does silence).
        var allZero = true
    }

    let name: String
    private let folder: URL
    private let lock = NSLock()
    private var file: AVAudioFile?
    private var current: Part?
    private var finished: [Part] = []
    private var expectedNextHost: Double?
    private var sumSquares: Double = 0
    private var levelFrames: Int = 0
    private var lastBufferAt: Double = 0

    init(name: String, folder: URL) {
        self.name = name
        self.folder = folder
    }

    /// Start a new part in the given format. Returns its file name.
    @discardableResult
    func open(format: AVAudioFormat, device: String) throws -> String {
        lock.lock(); defer { lock.unlock() }
        closeLocked()
        let fileName = "\(name)-\(finished.count).caf"
        file = try AVAudioFile(forWriting: folder.appendingPathComponent(fileName), settings: format.settings,
                               commonFormat: format.commonFormat, interleaved: format.isInterleaved)
        current = Part(file: fileName, sampleRate: format.sampleRate, channels: Int(format.channelCount),
                       interleaved: format.isInterleaved, device: device)
        expectedNextHost = nil
        return fileName
    }

    func write(_ buffer: AVAudioPCMBuffer, hostTime: UInt64) {
        lock.lock(); defer { lock.unlock() }
        guard let file, var part = current else { return }
        let host = CA.seconds(hostTime: hostTime)
        let duration = Double(buffer.frameLength) / part.sampleRate
        if part.frames == 0 { part.firstHost = host }
        if let expected = expectedNextHost {
            let gapMs = (host - expected) * 1000
            if abs(gapMs) > 20 {
                part.discontinuities += 1
                part.largestGapMs = max(part.largestGapMs, abs(gapMs))
            }
        }
        expectedNextHost = host + duration
        part.lastHost = host + duration
        part.frames += Int64(buffer.frameLength)

        if buffer.format.commonFormat == .pcmFormatFloat32 {
            for raw in UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList) {
                guard let data = raw.mData else { continue }
                let count = Int(raw.mDataByteSize) / MemoryLayout<Float>.size
                let samples = data.bindMemory(to: Float.self, capacity: count)
                var sum: Double = 0
                for i in 0..<count { sum += Double(samples[i] * samples[i]) }
                if sum > 0 { part.allZero = false }
                sumSquares += sum
                levelFrames += count
            }
        }
        lastBufferAt = CA.nowHostSeconds()
        current = part
        try? file.write(from: buffer)
    }

    /// RMS (0…1) of everything written since the last call.
    func takeLevel() -> Float {
        lock.lock(); defer { lock.unlock() }
        defer { sumSquares = 0; levelFrames = 0 }
        return levelFrames > 0 ? Float((sumSquares / Double(levelFrames)).squareRoot()) : 0
    }

    /// Seconds since a block last arrived; nil when no part is open or nothing has arrived yet.
    func secondsSinceLastBuffer() -> Double? {
        lock.lock(); defer { lock.unlock() }
        guard current != nil, lastBufferAt > 0 else { return nil }
        return CA.nowHostSeconds() - lastBufferAt
    }

    var hasReceivedAudio: Bool {
        lock.lock(); defer { lock.unlock() }
        return (current?.frames ?? 0) > 0 || finished.contains { $0.frames > 0 }
    }

    var currentPartIsAllZero: Bool {
        lock.lock(); defer { lock.unlock() }
        return current?.allZero ?? true
    }

    func close() {
        lock.lock(); defer { lock.unlock() }
        closeLocked()
    }

    private func closeLocked() {
        file = nil   // releasing the file finalises the container
        if let part = current { finished.append(part) }
        current = nil
        lastBufferAt = 0
    }

    var parts: [Part] {
        lock.lock(); defer { lock.unlock() }
        return finished
    }
}
