import AVFoundation
import CoreAudio
import Foundation

/// Everything the computer plays (except this app), captured digitally with a Core Audio process tap
/// (macOS 14.2+). The first start raises the system "record audio from other apps" prompt. Nothing is
/// muted or rerouted: the tap listens, the user's output device keeps playing.
final class SystemAudioTap {
    /// One captured block: the samples (valid only during the call) and the host-clock time of its first frame.
    typealias Handler = (_ buffer: AVAudioPCMBuffer, _ hostTime: UInt64) -> Void

    private let queue = DispatchQueue(label: "parley.meet.system-tap", qos: .userInitiated)
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateID = AudioObjectID(kAudioObjectUnknown)
    private var procID: AudioDeviceIOProcID?
    private(set) var format: AVAudioFormat?
    private(set) var outputDeviceName = ""

    func start(handler: @escaping Handler) throws {
        stop()
        let description = CATapDescription(stereoGlobalTapButExcludeProcesses: CA.ownProcessObject().map { [$0] } ?? [])
        description.uuid = UUID()
        description.name = "Parley Meet"
        description.isPrivate = true
        description.muteBehavior = .unmuted

        var tap = AudioObjectID(kAudioObjectUnknown)
        try CA.check(AudioHardwareCreateProcessTap(description, &tap), "create process tap")
        tapID = tap

        do {
            let asbd = try CA.value(tap, kAudioTapPropertyFormat, initial: AudioStreamBasicDescription())
            var streamDescription = asbd
            guard let format = AVAudioFormat(streamDescription: &streamDescription) else {
                throw CA.Failure(what: "read tap format", status: kAudioHardwareUnsupportedOperationError)
            }
            self.format = format

            // The tap is read through a private aggregate device clocked by the current output device.
            let output = try CA.defaultOutputDevice()
            outputDeviceName = CA.deviceName(output)
            guard let outputUID = CA.deviceUID(output) else {
                throw CA.Failure(what: "read output device", status: kAudioHardwareBadDeviceError)
            }
            let aggregate: [String: Any] = [
                kAudioAggregateDeviceNameKey: "Parley Meet capture",
                kAudioAggregateDeviceUIDKey: "parley-meet-" + UUID().uuidString,
                kAudioAggregateDeviceMainSubDeviceKey: outputUID,
                kAudioAggregateDeviceIsPrivateKey: true,
                kAudioAggregateDeviceIsStackedKey: false,
                kAudioAggregateDeviceTapAutoStartKey: true,
                kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
                kAudioAggregateDeviceTapListKey: [[
                    kAudioSubTapDriftCompensationKey: true,
                    kAudioSubTapUIDKey: description.uuid.uuidString,
                ]],
            ]
            var device = AudioObjectID(kAudioObjectUnknown)
            try CA.check(AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &device), "create capture device")
            aggregateID = device

            var proc: AudioDeviceIOProcID?
            let status = AudioDeviceCreateIOProcIDWithBlock(&proc, device, queue) { _, input, inputTime, _, _ in
                guard let buffer = AVAudioPCMBuffer(pcmFormat: format, bufferListNoCopy: input, deallocator: nil),
                      buffer.frameLength > 0 else { return }
                handler(buffer, inputTime.pointee.mHostTime)
            }
            try CA.check(status, "create capture callback")
            procID = proc
            try CA.check(AudioDeviceStart(device, proc), "start capture device")
        } catch {
            stop()
            throw error
        }
    }

    func stop() {
        if aggregateID != kAudioObjectUnknown {
            if let procID {
                AudioDeviceStop(aggregateID, procID)
                AudioDeviceDestroyIOProcID(aggregateID, procID)
            }
            AudioHardwareDestroyAggregateDevice(aggregateID)
        }
        if tapID != kAudioObjectUnknown { AudioHardwareDestroyProcessTap(tapID) }
        procID = nil
        aggregateID = AudioObjectID(kAudioObjectUnknown)
        tapID = AudioObjectID(kAudioObjectUnknown)
        // Let a callback already on the queue finish before the caller closes its file.
        queue.sync {}
    }
}
