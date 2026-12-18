import Accelerate
import AVFoundation
import Foundation

/// After a capture: lay both sources on one timeline and write the file a Parley segment would carry —
/// stereo AAC, LEFT = microphone, RIGHT = computer audio — plus a measure of how much of the computer's
/// sound leaked into the microphone.
enum StereoExport {
    static let sampleRate: Double = 48_000

    struct Result: Codable {
        var file: String
        var seconds: Double
        var micRMS: Float
        var systemRMS: Float
        /// Strongest normalised correlation between the two channels with the microphone trailing the
        /// computer by 0–300 ms. Near 0 = the mic did not hear the computer (headphones); high = echo.
        var bleedCorrelation: Float
        var bleedLagMs: Double
    }

    static func run(folder: URL, mic: [Track.Part], system: [Track.Part]) throws -> Result {
        let starts = (mic + system).filter { $0.frames > 0 }.map(\.firstHost)
        guard let t0 = starts.min() else { throw CA.Failure(what: "export (no audio was captured)", status: -1) }
        let end = (mic + system).filter { $0.frames > 0 }.map(\.lastHost).max() ?? t0
        let total = Int(((end - t0) * sampleRate).rounded(.up)) + 1
        guard total < Int(sampleRate) * 60 * 30 else { throw CA.Failure(what: "export (spike export is limited to 30 minutes)", status: -1) }

        var left = [Float](repeating: 0, count: total)
        var right = [Float](repeating: 0, count: total)
        try place(mic, into: &left, folder: folder, t0: t0)
        try place(system, into: &right, folder: folder, t0: t0)

        let name = "stereo-mic-left-computer-right.m4a"
        try writeAAC(left: left, right: right, to: folder.appendingPathComponent(name))
        let (correlation, lagMs) = bleed(mic: left, system: right)
        return Result(file: name, seconds: Double(total) / sampleRate, micRMS: rms(left), systemRMS: rms(right),
                      bleedCorrelation: correlation, bleedLagMs: lagMs)
    }

    private static func place(_ parts: [Track.Part], into channel: inout [Float], folder: URL, t0: Double) throws {
        for part in parts where part.frames > 0 {
            let samples = try mono48k(folder.appendingPathComponent(part.file))
            let offset = max(0, Int(((part.firstHost - t0) * sampleRate).rounded()))
            let count = min(samples.count, channel.count - offset)
            guard count > 0 else { continue }
            channel.replaceSubrange(offset..<(offset + count), with: samples[0..<count])
        }
    }

    /// A part file as mono 48 kHz: channels averaged, then resampled if the device ran at another rate.
    private static func mono48k(_ url: URL) throws -> [Float] {
        let file = try AVAudioFile(forReading: url)
        let format = file.processingFormat   // deinterleaved Float32 at the file's rate
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1 << 16) else { return [] }
        var mono: [Float] = []
        mono.reserveCapacity(Int(file.length))
        while file.framePosition < file.length {
            try file.read(into: buffer)
            let frames = Int(buffer.frameLength)
            guard frames > 0, let data = buffer.floatChannelData else { break }
            let channels = Int(format.channelCount)
            var block = [Float](repeating: 0, count: frames)
            for c in 0..<channels { vDSP_vadd(block, 1, data[c], 1, &block, 1, vDSP_Length(frames)) }
            var scale = 1 / Float(channels)
            vDSP_vsmul(block, 1, &scale, &block, 1, vDSP_Length(frames))
            mono.append(contentsOf: block)
        }
        return format.sampleRate == sampleRate ? mono : try resample(mono, from: format.sampleRate)
    }

    private static func resample(_ input: [Float], from rate: Double) throws -> [Float] {
        guard !input.isEmpty,
              let source = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1),
              let target = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
              let converter = AVAudioConverter(from: source, to: target),
              let inBuffer = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(input.count)),
              let outBuffer = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(Double(input.count) * sampleRate / rate) + 4096)
        else { return [] }
        input.withUnsafeBufferPointer { inBuffer.floatChannelData![0].update(from: $0.baseAddress!, count: input.count) }
        inBuffer.frameLength = AVAudioFrameCount(input.count)
        var supplied = false
        var failure: NSError?
        converter.convert(to: outBuffer, error: &failure) { _, status in
            if supplied { status.pointee = .endOfStream; return nil }
            supplied = true
            status.pointee = .haveData
            return inBuffer
        }
        if let failure { throw failure }
        return Array(UnsafeBufferPointer(start: outBuffer.floatChannelData![0], count: Int(outBuffer.frameLength)))
    }

    private static func writeAAC(left: [Float], right: [Float], to url: URL) throws {
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: sampleRate,
            AVNumberOfChannelsKey: 2,
            AVEncoderBitRateKey: 96_000,
        ]
        let file = try AVAudioFile(forWriting: url, settings: settings)
        let format = file.processingFormat
        let chunk = 1 << 15
        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(chunk)) else { return }
        var position = 0
        while position < left.count {
            let count = min(chunk, left.count - position)
            left.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress! + position, count: count) }
            right.withUnsafeBufferPointer { buffer.floatChannelData![1].update(from: $0.baseAddress! + position, count: count) }
            buffer.frameLength = AVAudioFrameCount(count)
            try file.write(from: buffer)
            position += count
        }
    }

    private static func rms(_ x: [Float]) -> Float {
        guard !x.isEmpty else { return 0 }
        var value: Float = 0
        vDSP_rmsqv(x, 1, &value, vDSP_Length(x.count))
        return value
    }

    /// Correlate at 8 kHz over the first two minutes, microphone trailing the computer by 0–300 ms.
    private static func bleed(mic: [Float], system: [Float]) -> (Float, Double) {
        let factor = 6
        let limit = min(mic.count, system.count, Int(sampleRate) * 120)
        let n = limit / factor
        let maxLag = Int(0.3 * sampleRate) / factor
        guard n > maxLag * 4 else { return (0, 0) }
        func decimate(_ x: [Float]) -> [Float] {
            (0..<n).map { i in
                var mean: Float = 0
                x.withUnsafeBufferPointer { vDSP_meanv($0.baseAddress! + i * factor, 1, &mean, vDSP_Length(factor)) }
                return mean
            }
        }
        let m = decimate(mic), s = decimate(system)
        let span = n - maxLag
        var energyS: Float = 0
        vDSP_svesq(s, 1, &energyS, vDSP_Length(span))
        guard energyS > 0 else { return (0, 0) }
        var best: Float = 0
        var bestLag = 0
        m.withUnsafeBufferPointer { mp in
            for lag in 0...maxLag {
                var dot: Float = 0, energyM: Float = 0
                vDSP_dotpr(mp.baseAddress! + lag, 1, s, 1, &dot, vDSP_Length(span))
                vDSP_svesq(mp.baseAddress! + lag, 1, &energyM, vDSP_Length(span))
                guard energyM > 0 else { continue }
                let value = abs(dot) / (energyM * energyS).squareRoot()
                if value > best { best = value; bestLag = lag }
            }
        }
        return (best, Double(bestLag * factor) / sampleRate * 1000)
    }
}
