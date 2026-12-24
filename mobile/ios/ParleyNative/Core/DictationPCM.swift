import AVFoundation

/// One converter per tap installation. The file and network both consume the
/// same filtered mono stream, independent of the current hardware format.
final class DictationPCM {
    enum Failure: Error { case conversion }
    private let converter: AVAudioConverter

    init(input: AVAudioFormat) throws {
        guard input.sampleRate > 0, input.channelCount > 0,
              let mono = AVAudioFormat(standardFormatWithSampleRate: 16000, channels: 1),
              let converter = AVAudioConverter(from: input, to: mono) else { throw Failure.conversion }
        converter.downmix = true
        converter.sampleRateConverterQuality = AVAudioQuality.high.rawValue
        self.converter = converter
    }

    /// Copy the underlying buffers without interpreting the sample representation.
    static func copy(_ source: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard source.frameLength > 0,
              let copy = AVAudioPCMBuffer(pcmFormat: source.format, frameCapacity: source.frameLength) else { return nil }
        copy.frameLength = source.frameLength
        let buffers = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
        for (index, input) in UnsafeMutableAudioBufferListPointer(source.mutableAudioBufferList).enumerated() {
            guard let src = input.mData, let dst = buffers[index].mData,
                  input.mDataByteSize <= buffers[index].mDataByteSize else { return nil }
            dst.copyMemory(from: src, byteCount: Int(input.mDataByteSize))
        }
        return copy
    }

    /// Pass nil once on route change or stop to drain the resampler tail.
    func convert(_ input: AVAudioPCMBuffer?) throws -> AVAudioPCMBuffer {
        if let input, input.format != converter.inputFormat { throw Failure.conversion }
        let frames = Double(input?.frameLength ?? 0) * 16000 / converter.inputFormat.sampleRate
        guard let output = AVAudioPCMBuffer(pcmFormat: converter.outputFormat,
                                            frameCapacity: AVAudioFrameCount(frames) + 4096) else { throw Failure.conversion }
        var supplied = false
        var error: NSError?
        let result = converter.convert(to: output, error: &error) { _, status in
            guard let input else { status.pointee = .endOfStream; return nil }
            if supplied { status.pointee = .noDataNow; return nil }
            supplied = true
            status.pointee = .haveData
            return input
        }
        if let error { throw error }
        guard result != .error else { throw Failure.conversion }
        return output
    }
}
