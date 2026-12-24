import Foundation

enum DictationCueData {
    // Stretch the existing recorder tick to two different lengths. Shorter
    // playback raises its pitch. Lift the quiet tail and taper both edges.
    static func wav(start: Bool) -> Data {
        let source = tick.dropFirst(44)
        let samples = source.withUnsafeBytes { raw in
            (0..<(raw.count / 2)).map { Double(raw.loadUnaligned(fromByteOffset: 2 * $0, as: Int16.self)) }
        }
        var data = Data(tick.prefix(44))
        for ms in (start ? [78, 60] : [94]) {
            let count = ms * 48
            for i in 0..<count {
                let fraction = Double(i) / Double(count)
                let sample = samples[Int(fraction * Double(samples.count))]
                let fade = min(1, Double(i) / 144, Double(count - i) / 480)
                let gain = 6 * pow(0.05, -fraction) * fade
                var value = Int16(clamping: Int(sample * gain)).littleEndian
                withUnsafeBytes(of: &value) { data.append(contentsOf: $0) }
            }
        }
        for offset in [4, 40] {
            var size = UInt32(data.count - offset - 4).littleEndian
            withUnsafeBytes(of: &size) { data.replaceSubrange(offset..<(offset + 4), with: $0) }
        }
        return data
    }

    private static let tick: Data = {
        let rate = 48000
        let count = rate * 30 / 1000
        var data = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ value: T) {
            var little = value.littleEndian
            withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
        }
        append(UInt32(36 + count * 2))
        data.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16))
        append(UInt16(1))
        append(UInt16(1))
        append(UInt32(rate))
        append(UInt32(rate * 2))
        append(UInt16(2))
        append(UInt16(16))
        data.append(contentsOf: "data".utf8)
        append(UInt32(count * 2))
        var phase = 0.0
        for i in 0..<count {
            let t = Double(i) / Double(rate)
            let triangle = 4 * abs(phase - floor(phase + 0.5)) - 1
            let gain = 0.04 * pow(0.025, t / 0.03)
            append(Int16(triangle * gain * 32767))
            phase += min(1200, 1000 + t * 10000) / Double(rate)
        }
        return data
    }()
}
