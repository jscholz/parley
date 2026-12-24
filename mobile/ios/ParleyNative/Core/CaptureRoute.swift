// AVAudioSession.RouteChangeReason is unavailable to the macOS Core tests.
// Carry the input comparison alongside the raw reason since a device event
// can describe an output-only change.
func shouldRestartCapture(reason: (rawValue: UInt, inputChanged: Bool),
                          engineRunning: Bool, formatChanged: Bool) -> Bool {
    if !engineRunning || formatChanged { return true }
    switch reason.rawValue {
    case 1, 2: // newDeviceAvailable, oldDeviceUnavailable
        return reason.inputChanged
    default:
        return false
    }
}
