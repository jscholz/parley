import AVFoundation
import AudioToolbox

/// Turns MP3 bytes into playable sound as they arrive, so speech can start on the first packets of a download
/// instead of after the last. Feed it data in whatever slices the network delivers; it hands back PCM buffers.
final class MP3StreamDecoder {
    /// Called with each stretch of decoded sound, in order.
    var onBuffer: (AVAudioPCMBuffer) -> Void = { _ in }
    /// The format of the buffers, known once the first packets have been parsed.
    private(set) var outputFormat: AVAudioFormat?
    private(set) var decodedFrames: AVAudioFramePosition = 0

    private var stream: AudioFileStreamID?
    private var sourceFormat: AVAudioFormat?
    private var converter: AVAudioConverter?

    init() {
        let me = Unmanaged.passUnretained(self).toOpaque()
        AudioFileStreamOpen(me, { clientData, stream, property, _ in
            Unmanaged<MP3StreamDecoder>.fromOpaque(clientData).takeUnretainedValue().propertyChanged(stream, property)
        }, { clientData, byteCount, packetCount, bytes, descriptions in
            Unmanaged<MP3StreamDecoder>.fromOpaque(clientData).takeUnretainedValue()
                .packets(bytes: bytes, byteCount: byteCount, count: packetCount, descriptions: descriptions)
        }, kAudioFileMP3Type, &stream)
    }

    deinit {
        if let stream { AudioFileStreamClose(stream) }
    }

    func feed(_ data: Data) {
        guard let stream, !data.isEmpty else { return }
        data.withUnsafeBytes { raw in
            _ = AudioFileStreamParseBytes(stream, UInt32(raw.count), raw.baseAddress, [])
        }
    }

    private func propertyChanged(_ stream: AudioFileStreamID, _ property: AudioFileStreamPropertyID) {
        guard property == kAudioFileStreamProperty_DataFormat, converter == nil else { return }
        var description = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        guard AudioFileStreamGetProperty(stream, kAudioFileStreamProperty_DataFormat, &size, &description) == noErr,
              let source = AVAudioFormat(streamDescription: &description),
              let output = AVAudioFormat(standardFormatWithSampleRate: description.mSampleRate, channels: max(1, description.mChannelsPerFrame)),
              let converter = AVAudioConverter(from: source, to: output) else { return }
        sourceFormat = source
        outputFormat = output
        self.converter = converter
    }

    private func packets(bytes: UnsafeRawPointer, byteCount: UInt32, count: UInt32,
                         descriptions: UnsafeMutablePointer<AudioStreamPacketDescription>?) {
        guard let converter, let sourceFormat, let outputFormat, count > 0, let descriptions else { return }
        let compressed = AVAudioCompressedBuffer(format: sourceFormat, packetCapacity: count, maximumPacketSize: Int(byteCount))
        compressed.data.copyMemory(from: bytes, byteCount: Int(byteCount))
        compressed.byteLength = byteCount
        compressed.packetCount = count
        if let target = compressed.packetDescriptions {
            target.update(from: descriptions, count: Int(count))
        }
        let framesPerPacket = max(1, sourceFormat.streamDescription.pointee.mFramesPerPacket)
        guard let pcm = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: count * framesPerPacket + 4096) else { return }
        var handedOver = false
        var error: NSError?
        converter.convert(to: pcm, error: &error) { _, status in
            if handedOver {
                status.pointee = .noDataNow
                return nil
            }
            handedOver = true
            status.pointee = .haveData
            return compressed
        }
        guard error == nil, pcm.frameLength > 0 else { return }
        decodedFrames += AVAudioFramePosition(pcm.frameLength)
        onBuffer(pcm)
    }
}

/// One download of speech that can be read while it is still arriving, and read again from the start afterwards.
final class SpeechFetch: @unchecked Sendable {
    private let lock = NSLock()
    private var data = Data()
    private var finished = false
    private var failed = false
    private var task: Task<Void, Never>?

    init(request: URLRequest, session: URLSession = .shared) {
        task = Task { [weak self] in
            do {
                let (bytes, response) = try await session.bytes(for: request)
                guard (response as? HTTPURLResponse).map({ (200..<300).contains($0.statusCode) }) ?? true else { throw URLError(.badServerResponse) }
                var pending = Data()
                for try await byte in bytes {
                    pending.append(byte)
                    if pending.count >= 2048 {
                        self?.append(pending)
                        pending.removeAll(keepingCapacity: true)
                    }
                }
                self?.append(pending)
                self?.end(failed: false)
            } catch {
                self?.end(failed: true)
            }
        }
    }

    /// For audio already held: behaves like a download that has finished.
    init(complete data: Data) {
        self.data = data
        finished = true
    }

    deinit { task?.cancel() }

    func cancel() { task?.cancel() }

    private func append(_ more: Data) {
        guard !more.isEmpty else { return }
        lock.lock(); data.append(more); lock.unlock()
    }

    private func end(failed: Bool) {
        lock.lock(); finished = true; self.failed = failed; lock.unlock()
    }

    /// Everything received after `offset`, and whether the download is over.
    func read(from offset: Int) -> (data: Data, finished: Bool, failed: Bool) {
        lock.lock(); defer { lock.unlock() }
        return (offset < data.count ? data.subdata(in: offset..<data.count) : Data(), finished, failed)
    }

    /// The whole clip, once it has fully and successfully arrived.
    var complete: Data? {
        lock.lock(); defer { lock.unlock() }
        return finished && !failed && !data.isEmpty ? data : nil
    }
}
