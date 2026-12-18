import CoreAudio
import Foundation

/// Small typed readers over Core Audio's property API, plus host-clock conversion. Public API only.
enum CA {
    struct Failure: Error, CustomStringConvertible {
        let what: String
        let status: OSStatus
        var description: String { "\(what) failed (\(status) \(CA.fourCC(status)))" }
    }

    static func fourCC(_ status: OSStatus) -> String {
        let n = UInt32(bitPattern: status)
        let bytes = [UInt8(n >> 24 & 0xff), UInt8(n >> 16 & 0xff), UInt8(n >> 8 & 0xff), UInt8(n & 0xff)]
        guard bytes.allSatisfy({ $0 >= 32 && $0 < 127 }) else { return "" }
        return "'" + String(bytes: bytes, encoding: .ascii)! + "'"
    }

    static func check(_ status: OSStatus, _ what: String) throws {
        if status != noErr { throw Failure(what: what, status: status) }
    }

    static func address(_ selector: AudioObjectPropertySelector,
                        scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
        AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
    }

    /// A fixed-size property (a number, an id, a stream description).
    static func value<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, initial: T,
                         scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) throws -> T {
        var addr = address(selector, scope: scope)
        var value = initial
        var size = UInt32(MemoryLayout<T>.size)
        let status = withUnsafeMutablePointer(to: &value) {
            AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0)
        }
        try check(status, "read property \(fourCC(OSStatus(bitPattern: selector)))")
        return value
    }

    static func string(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
        var addr = address(selector)
        var ref: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &ref) {
            AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0)
        }
        guard status == noErr, let ref else { return nil }
        return ref.takeRetainedValue() as String
    }

    static func objectList(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> [AudioObjectID] {
        var addr = address(selector)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(object, &addr, 0, nil, &size) == noErr, size > 0 else { return [] }
        var ids = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
        let status = ids.withUnsafeMutableBytes {
            AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0.baseAddress!)
        }
        guard status == noErr else { return [] }
        return Array(ids.prefix(Int(size) / MemoryLayout<AudioObjectID>.size))
    }

    static let system = AudioObjectID(kAudioObjectSystemObject)

    static func defaultOutputDevice() throws -> AudioObjectID {
        try value(system, kAudioHardwarePropertyDefaultOutputDevice, initial: AudioObjectID(kAudioObjectUnknown))
    }

    static func defaultInputDevice() throws -> AudioObjectID {
        try value(system, kAudioHardwarePropertyDefaultInputDevice, initial: AudioObjectID(kAudioObjectUnknown))
    }

    static func deviceUID(_ device: AudioObjectID) -> String? { string(device, kAudioDevicePropertyDeviceUID) }
    static func deviceName(_ device: AudioObjectID) -> String { string(device, kAudioObjectPropertyName) ?? "device \(device)" }

    /// This app's own audio process object, so a system-wide tap can leave our own sound out. Nil when the
    /// app has not touched audio yet (it then has nothing to leave out).
    static func ownProcessObject() -> AudioObjectID? {
        var addr = address(kAudioHardwarePropertyTranslatePIDToProcessObject)
        var pid = getpid()
        var object = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = AudioObjectGetPropertyData(system, &addr, UInt32(MemoryLayout<pid_t>.size), &pid, &size, &object)
        return status == noErr && object != kAudioObjectUnknown ? object : nil
    }

    /// Call `handler` on `queue` whenever a system-level property changes. Returns a remover.
    static func observe(_ selector: AudioObjectPropertySelector, queue: DispatchQueue, handler: @escaping () -> Void) -> () -> Void {
        var addr = address(selector)
        let block: AudioObjectPropertyListenerBlock = { _, _ in handler() }
        AudioObjectAddPropertyListenerBlock(system, &addr, queue, block)
        return {
            var addr = address(selector)
            AudioObjectRemovePropertyListenerBlock(system, &addr, queue, block)
        }
    }

    // Host clock (mach ticks) → seconds. Both capture paths stamp buffers on this clock.
    private static let timebase: mach_timebase_info_data_t = {
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        return info
    }()

    static func seconds(hostTime: UInt64) -> Double {
        Double(hostTime) * Double(timebase.numer) / Double(timebase.denom) / 1_000_000_000
    }

    static func nowHostSeconds() -> Double { seconds(hostTime: mach_absolute_time()) }
}

/// Apps that have the microphone open right now: the signal a call has started or ended.
struct MicUser: Equatable, Identifiable {
    let pid: pid_t
    let bundleID: String
    var id: pid_t { pid }

    static func current() -> [MicUser] {
        let own = getpid()
        return CA.objectList(CA.system, kAudioHardwarePropertyProcessObjectList).compactMap { object in
            guard let running = try? CA.value(object, kAudioProcessPropertyIsRunningInput, initial: UInt32(0)), running != 0,
                  let pid = try? CA.value(object, kAudioProcessPropertyPID, initial: pid_t(0)), pid != own
            else { return nil }
            return MicUser(pid: pid, bundleID: CA.string(object, kAudioProcessPropertyBundleID) ?? "pid \(pid)")
        }.sorted { $0.bundleID < $1.bundleID }
    }
}
