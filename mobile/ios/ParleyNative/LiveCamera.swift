import AVFoundation
import SwiftUI

@MainActor @Observable
final class LiveCamera {
    let meeting: Bool
    init(meeting: Bool = false) {
        self.meeting = meeting
        wanted = !meeting && UserDefaults.standard.bool(forKey: "parley.liveCamera")
    }

    var wanted: Bool {
        didSet { if !meeting { UserDefaults.standard.set(wanted, forKey: "parley.liveCamera") } }
    }
    var active: Bool { preview != nil }
    var busy: Bool { starting || active || paused }
    var paused: Bool { pauseReason != nil }
    private var pauseReason: CameraPause?
    private var starting = false
    private var feedStarted = false
    private(set) var preview: AVCaptureVideoPreviewLayer?
    private(set) var front = true
    private(set) var canSwitch = false
    var report: ((String) -> Void)?
    private(set) var lastSent = Date.distantPast
    private var generation = CameraGeneration()
    private var feed: CameraFeed?
    private var nextID = 0
    var send: (([Data]) -> Bool)?

    var snapshot: ((Data, Date) -> Void)?
    private var connected: Bool { send != nil || snapshot != nil }

    func toggle() {
        wanted = !busy
        if busy { stop() } else { start() }
    }

    func handle(_ event: CameraPause.Event, token: Int? = nil) {
        let action = CameraPause.action(event, paused: pauseReason, wanted: wanted && busy,
                                        live: connected, current: token.map { generation.accepts($0) } ?? true)
        switch action {
        case .none: break
        case .pause:
            if meeting { MeetingRecorder.shared.agent.cameraOff() }
            // Keep the session and its end observer until recovery or teardown.
            pauseReason = .interruption
            lastSent = .distantPast
        case .suspend:
            if meeting { MeetingRecorder.shared.agent.cameraOff() }
            stop()
            pauseReason = .background
        case .resume:
            // Invalidate the old feed before awaiting permission again.
            release()
            start(front: front)
        }
    }

    func start(front: Bool = true) {
        guard wanted, connected, !starting, !paused else { return }
        if UIApplication.shared.applicationState == .background {
            pauseReason = .background
            return
        }
        let previous = active ? self.front : nil
        starting = true
        let token = generation.begin()
        Task {
            guard generation.accepts(token) else { return }
            let allowed = await AVCaptureDevice.requestAccess(for: .video)
            guard generation.accepts(token) else { return }
            guard allowed else { return failed("Camera permission was denied.") }
            let cameras = AVCaptureDevice.DiscoverySession(deviceTypes: [.builtInWideAngleCamera],
                                                           mediaType: .video, position: .unspecified).devices
            canSwitch = cameras.contains { $0.position == .front } && cameras.contains { $0.position == .back }
            let target = cameras.first { $0.position == (front ? .front : .back) }
            let fallback = previous.flatMap { facing in cameras.first { $0.position == (facing ? .front : .back) } }
            guard let camera = target ?? fallback ?? cameras.first else { return failed("No camera was found.") }
            open(camera, fallback: target == nil ? nil : fallback, switching: previous != nil)
        }
    }

    private func open(_ device: AVCaptureDevice, fallback: AVCaptureDevice?, switching: Bool) {
        let token = generation.begin()
        self.feed?.stop()
        preview = nil
        lastSent = .distantPast
        let feed = CameraFeed { [weak self] jpeg, date in
            guard let self, self.generation.accepts(token), self.active, !self.paused else { return }
            self.snapshot?(jpeg, date)
            guard self.send != nil else { return }
            self.nextID += 1
            if self.send?(CameraFrames.pieces(jpeg, id: self.nextID)) == true { self.lastSent = Date() }
        }
        self.feed = feed
        // Attach before startRunning. The same layer follows the view through size changes.
        let layer = AVCaptureVideoPreviewLayer(session: feed.session)
        layer.videoGravity = .resizeAspectFill
        feed.start(device, event: { [weak self] event in
            self?.handle(event, token: token)
        }, error: { [weak self] in
            guard let self, self.generation.accepts(token), !self.paused else { return }
            if self.starting, let fallback { self.open(fallback, fallback: nil, switching: true); return }
            self.failed("The camera stopped unexpectedly.")
        }) { [weak self] started in
            guard let self, self.generation.accepts(token) else { return }
            guard started else {
                if self.paused { return }
                if let fallback { self.open(fallback, fallback: nil, switching: true); return }
                return self.failed("The camera could not be started.")
            }
            let restored = switching && self.front == (device.position == .front)
            self.front = device.position == .front
            self.starting = false
            self.feedStarted = true
            self.preview = layer
            if restored { self.report?("Couldn’t switch cameras. The previous camera is back on.") }
        }
    }

    private func failed(_ reason: String) {
        let firstStart = !feedStarted
        stop()
        if firstStart { wanted = false }
        report?(reason + (meeting ? " Meeting audio continues." : " The call continues with audio only."))
    }

    func stop() {
        if feedStarted { _ = send?([CameraFrames.off]) }
        feedStarted = false
        release()
    }

    private func release() {
        generation.stop()
        pauseReason = nil
        starting = false
        feed?.stop()
        feed = nil
        preview = nil
        lastSent = .distantPast
    }
}

/// Session work and JPEG encoding stay off the main actor. The preview layer alone mirrors the front camera.
private final class CameraFeed: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    private static let queue = DispatchQueue(label: "parley.live.camera", qos: .userInitiated)
    let session = AVCaptureSession()
    private static let context = CIContext(options: [.cacheIntermediates: false])
    private var observers: [NSObjectProtocol] = []
    private var rotation: AVCaptureDevice.RotationCoordinator?
    private var last = -Double.infinity
    private let deliver: @MainActor (Data, Date) -> Void

    init(deliver: @escaping @MainActor (Data, Date) -> Void) { self.deliver = deliver }

    func start(_ device: AVCaptureDevice, event: @escaping @MainActor (CameraPause.Event) -> Void,
               error: @escaping @MainActor () -> Void,
               completion: @escaping @MainActor (Bool) -> Void) {
        // VERIFY-COMPILE: Check notification callback isolation with the iOS SDK.
        func observe(_ name: Notification.Name, _ action: @escaping @MainActor () -> Void) {
            observers.append(NotificationCenter.default.addObserver(forName: name, object: session, queue: nil) { _ in
                DispatchQueue.main.async { action() }
            })
        }
        observe(AVCaptureSession.wasInterruptedNotification) { event(.interrupted) }
        observe(AVCaptureSession.interruptionEndedNotification) { event(.interruptionEnded) }
        observe(AVCaptureSession.runtimeErrorNotification, error)
        Self.queue.async { [self] in
            session.automaticallyConfiguresApplicationAudioSession = false
            if session.canSetSessionPreset(.hd1280x720) { session.sessionPreset = .hd1280x720 }
            let output = AVCaptureVideoDataOutput()
            guard let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) else {
                return DispatchQueue.main.async { completion(false) }
            }
            session.addInput(input)
            guard session.canAddOutput(output) else { return DispatchQueue.main.async { completion(false) } }
            session.addOutput(output)
            output.alwaysDiscardsLateVideoFrames = true
            output.setSampleBufferDelegate(self, queue: Self.queue)
            if let connection = output.connection(with: .video), connection.isVideoMirroringSupported {
                connection.automaticallyAdjustsVideoMirroring = false
                connection.isVideoMirrored = false
            }
            rotation = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: nil)
            session.startRunning()
            let interrupted = session.isInterrupted
            let started = session.isRunning
            DispatchQueue.main.async {
                if interrupted { event(.interrupted) }
                completion(started)
            }
        }
    }

    func stop() {
        for observer in observers { NotificationCenter.default.removeObserver(observer) }
        observers = []
        Self.queue.async { [self] in session.stopRunning() }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput buffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let time = CMSampleBufferGetPresentationTimeStamp(buffer).seconds
        guard time - last >= 1, let pixel = CMSampleBufferGetImageBuffer(buffer) else { return }
        last = time
        let taken = Date()
        autoreleasepool {
            let angle = rotation?.videoRotationAngleForHorizonLevelCapture ?? 90
            let rotated = CIImage(cvPixelBuffer: pixel).transformed(by: .init(rotationAngle: -angle * .pi / 180))
            let size = CameraFrames.outputSize(rotated.extent.size)
            let scale = max(size.width / rotated.extent.width, size.height / rotated.extent.height)
            let image = rotated.transformed(by: .init(scaleX: scale, y: scale))
            // Translate before cropping so rounding a fractional origin cannot add a pixel.
            let centered = image.transformed(by: .init(translationX: size.width / 2 - image.extent.midX,
                                                       y: size.height / 2 - image.extent.midY))
            guard let result = Self.context.createCGImage(centered, from: CGRect(origin: .zero, size: size)),
                  let data = UIImage(cgImage: result).jpegData(compressionQuality: 0.85) else { return }
            DispatchQueue.main.async { [deliver] in deliver(data, taken) }
        }
    }
}

private struct CameraPreview: UIViewRepresentable {
    let video: AVCaptureVideoPreviewLayer
    let mirrored: Bool

    final class Preview: UIView {
        var video: AVCaptureVideoPreviewLayer?
        var rotation: AVCaptureDevice.RotationCoordinator?
        var observation: NSKeyValueObservation?

        override func layoutSubviews() {
            super.layoutSubviews()
            video?.frame = bounds
        }
    }

    func makeUIView(context: Context) -> Preview { Preview() }
    func updateUIView(_ view: Preview, context: Context) {
        guard view.video !== video else { return }
        view.observation = nil
        view.video?.removeFromSuperlayer()
        view.video = video
        view.layer.addSublayer(video)
        video.frame = view.bounds
        if let connection = video.connection, connection.isVideoMirroringSupported {
            connection.automaticallyAdjustsVideoMirroring = false
            connection.isVideoMirrored = mirrored
        }
        guard let input = video.session?.inputs.first as? AVCaptureDeviceInput else { return }
        let rotation = AVCaptureDevice.RotationCoordinator(device: input.device, previewLayer: video)
        view.rotation = rotation
        // VERIFY-COMPILE: Check the SDK's Swift KVO key path and actor isolation.
        view.observation = rotation.observe(\.videoRotationAngleForHorizonLevelPreview, options: [.initial, .new]) { [weak video] coordinator, _ in
            let angle = coordinator.videoRotationAngleForHorizonLevelPreview
            if let connection = video?.connection, connection.isVideoRotationAngleSupported(angle) {
                connection.videoRotationAngle = angle
            }
        }
    }
}

struct CallSelfView: View {
    let camera: LiveCamera
    @AppStorage("parley.selfViewCorner") private var corner = SelfViewArea.Corner.topRight
    @State private var minimized = false
    @GestureState private var drag = CGSize.zero

    var body: some View {
        GeometryReader { geometry in
            let area = SelfViewArea(viewport: geometry.size, minimized: minimized)
            let anchor = area.position(corner)
            let point = area.clamp(CGPoint(x: anchor.x + drag.width, y: anchor.y + drag.height))
            let compact = area.size.width < 120
            if let video = camera.preview {
                CameraPreview(video: video, mirrored: camera.front)
                    .frame(width: area.size.width, height: area.size.height)
                    .overlay {
                        if compact {
                            control("arrow.up.left.and.arrow.down.right", "Expand") { minimized = false }
                        } else {
                            controls
                        }
                    }
                    .clipShape(RoundedRectangle(cornerRadius: compact ? 28 : 18))
                    .shadow(color: .black.opacity(0.28), radius: 6, y: 2)
                    .contentShape(Rectangle())
                    .highPriorityGesture(DragGesture(minimumDistance: 8, coordinateSpace: .global)
                        .updating($drag) { value, state, _ in state = value.translation }
                        .onEnded { value in
                            let drop = CGPoint(x: anchor.x + value.translation.width, y: anchor.y + value.translation.height)
                            withAnimation(.snappy) { corner = area.nearest(area.clamp(drop)) }
                        })
                    .offset(x: point.x, y: point.y)
            }
        }
    }

    private var controls: some View {
        VStack(spacing: 0) {
            HStack {
                if camera.canSwitch && !camera.paused {
                    control("camera.rotate.fill", "Switch camera") { camera.start(front: !camera.front) }
                }
                Spacer()
                control("arrow.down.right.and.arrow.up.left", "Minimize") { minimized = true }
            }
            Spacer()
            TimelineView(.periodic(from: .now, by: 1)) { tick in
                if camera.meeting || tick.date.timeIntervalSince(camera.lastSent) <= 2.5 {
                    Text(camera.meeting ? (camera.paused ? "Camera paused" : "Meeting · 1/s") : "Voice sees · 1/s").font(.caption2.bold()).foregroundStyle(.white)
                        .padding(4).background(.black.opacity(0.65), in: Capsule())
                }
            }
        }
        .padding(2)
    }

    private func control(_ symbol: String, _ label: String,
                         action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.footnote.bold()).foregroundStyle(.white)
                .frame(width: 34, height: 34).background(.black.opacity(0.55), in: Circle()).frame(width: 44, height: 44)
        }
        .buttonStyle(.plain).accessibilityLabel(label)
    }
}
