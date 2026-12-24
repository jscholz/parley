enum MeetingPocketLock {
    /// The recorder counts startup as busy, but only gets a capture ID after capture starts.
    static func isPresented(requested: Bool, isRecording: Bool, captureID: String?) -> Bool {
        requested && isRecording && captureID != nil
    }
}
