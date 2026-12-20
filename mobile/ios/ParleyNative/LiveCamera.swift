import AVFoundation
import SwiftUI

@MainActor @Observable
final class LiveCamera {
    var wanted = UserDefaults.standard.bool(forKey: "parley.liveCamera") {
        didSet { UserDefaults.standard.set(wanted, forKey: "parley.liveCamera") }
    }
    private(set) var active = false
    private(set) var preview: AVCaptureSession?
    private(set) var front = true
    private(set) var canSwitch = false
    private(set) var message: String?
    private(set) var lastSent = Date.distantPast
    private var generation = CameraGeneration()
    private var feed: CameraFeed?
    private var nextID = 0
    var send: (([Data]) -> Bool)?

    func toggle() {
        wanted = !active
        if active { stop() } else { start() }
    }

    func start(front: Bool = true) {
        let token = generation.begin()
        feed?.stop()
        feed = nil
        preview = nil
        active = true
        message = nil
        self.front = front
        Task {
            guard generation.accepts(token) else { return }
            let allowed = await AVCaptureDevice.requestAccess(for: .video)
            guard generation.accepts(token) else { return }
            guard allowed else { return failed("Camera permission was denied.") }
            let cameras = AVCaptureDevice.DiscoverySession(deviceTypes: [.builtInWideAngleCamera],
                                                           mediaType: .video, position: .unspecified).devices
            canSwitch = cameras.contains { $0.position == .front } && cameras.contains { $0.position == .back }
            guard let camera = cameras.first(where: { $0.position == (front ? .front : .back) }) ?? cameras.first else {
                return failed("No camera was found.")
            }
            self.front = camera.position == .front
            // Register ownership before starting. Stop is queued on the same serial queue as startRunning,
            // even if the user switches cameras or hangs up while startRunning is blocked.
            let feed = CameraFeed { [weak self] jpeg in
                guard let self, self.generation.accepts(token) else { return }
                self.nextID += 1
                if self.send?(CameraFrames.pieces(jpeg, id: self.nextID)) == true { self.lastSent = Date() }
            }
            self.feed = feed
            feed.start(camera) { [weak self] session in
                guard let self, self.generation.accepts(token) else { return }
                guard let session else { return self.failed("The camera could not be started.") }
                self.preview = session
            }
        }
    }

    private func failed(_ reason: String) {
        stop()
        wanted = false
        message = reason + " The call continues with audio only."
    }

    func stop() {
        generation.stop()
        if active { _ = send?([CameraFrames.off]) }
        feed?.stop()
        feed = nil
        preview = nil
        lastSent = .distantPast
        message = nil
        active = false
    }
}

/// Session work and JPEG encoding stay off the main actor. The preview layer alone mirrors the front camera.
private final class CameraFeed: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    private static let queue = DispatchQueue(label: "parley.live.camera", qos: .userInitiated)
    private let session = AVCaptureSession()
    private let context = CIContext()
    private var rotation: AVCaptureDevice.RotationCoordinator?
    private var last = -Double.infinity
    private let deliver: @MainActor (Data) -> Void

    init(deliver: @escaping @MainActor (Data) -> Void) { self.deliver = deliver }

    func start(_ device: AVCaptureDevice, completion: @escaping @MainActor (AVCaptureSession?) -> Void) {
        Self.queue.async { [self] in
            session.automaticallyConfiguresApplicationAudioSession = false
            if session.canSetSessionPreset(.hd1280x720) { session.sessionPreset = .hd1280x720 }
            let output = AVCaptureVideoDataOutput()
            guard let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) else {
                return DispatchQueue.main.async { completion(nil) }
            }
            session.addInput(input)
            guard session.canAddOutput(output) else { return DispatchQueue.main.async { completion(nil) } }
            session.addOutput(output)
            output.alwaysDiscardsLateVideoFrames = true
            output.setSampleBufferDelegate(self, queue: Self.queue)
            if let connection = output.connection(with: .video), connection.isVideoMirroringSupported {
                connection.automaticallyAdjustsVideoMirroring = false
                connection.isVideoMirrored = false
            }
            rotation = AVCaptureDevice.RotationCoordinator(device: device, previewLayer: nil)
            session.startRunning()
            let started = session.isRunning
            DispatchQueue.main.async { [self] in completion(started ? session : nil) }
        }
    }

    func stop() {
        Self.queue.async { [self] in session.stopRunning() }
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput buffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let time = CMSampleBufferGetPresentationTimeStamp(buffer).seconds
        guard time - last >= 1, let pixel = CMSampleBufferGetImageBuffer(buffer) else { return }
        last = time
        let angle = rotation?.videoRotationAngleForHorizonLevelCapture ?? 90
        let rotated = CIImage(cvPixelBuffer: pixel).transformed(by: .init(rotationAngle: -angle * .pi / 180))
        let size = CameraFrames.outputSize(rotated.extent.size)
        let scale = max(size.width / rotated.extent.width, size.height / rotated.extent.height)
        let image = rotated.transformed(by: .init(scaleX: scale, y: scale))
        // Translate before cropping so rounding a fractional origin cannot add a pixel.
        let centered = image.transformed(by: .init(translationX: size.width / 2 - image.extent.midX,
                                                   y: size.height / 2 - image.extent.midY))
        guard let result = context.createCGImage(centered, from: CGRect(origin: .zero, size: size)),
              let data = UIImage(cgImage: result).jpegData(compressionQuality: 0.85) else { return }
        DispatchQueue.main.async { [deliver] in deliver(data) }
    }
}

private struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession
    let mirrored: Bool

    final class Preview: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var video: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
        override func layoutSubviews() {
            super.layoutSubviews()
            let angle: CGFloat
            switch window?.windowScene?.interfaceOrientation {
            case .landscapeLeft: angle = 180
            case .landscapeRight: angle = 0
            case .portraitUpsideDown: angle = 270
            default: angle = 90
            }
            if let connection = video.connection, connection.isVideoRotationAngleSupported(angle) {
                connection.videoRotationAngle = angle
            }
        }
    }

    func makeUIView(context: Context) -> Preview { Preview() }
    func updateUIView(_ view: Preview, context: Context) {
        guard view.video.session !== session else { return }
        view.video.session = session
        view.video.videoGravity = .resizeAspectFill
        if let connection = view.video.connection, connection.isVideoMirroringSupported {
            connection.automaticallyAdjustsVideoMirroring = false
            connection.isVideoMirrored = mirrored
        }
        view.setNeedsLayout()
    }
}

struct CallSelfView: View {
    let camera: LiveCamera
    let end: () -> Void
    @AppStorage("parley.selfViewCorner") private var corner = SelfViewArea.Corner.topRight
    @State private var minimized = false
    @GestureState private var drag = CGSize.zero

    var body: some View {
        GeometryReader { geometry in
            let area = SelfViewArea(viewport: geometry.size, minimized: minimized)
            let anchor = area.position(corner)
            let point = area.clamp(CGPoint(x: anchor.x + drag.width, y: anchor.y + drag.height))
            let compact = area.size.width < 120
            if let session = camera.preview {
                CameraPreview(session: session, mirrored: camera.front)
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
                    .simultaneousGesture(DragGesture(coordinateSpace: .global)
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
                if camera.canSwitch {
                    control("camera.rotate.fill", "Switch camera") { camera.start(front: !camera.front) }
                }
                Spacer()
                control("arrow.down.right.and.arrow.up.left", "Minimize") { minimized = true }
            }
            Spacer()
            TimelineView(.periodic(from: .now, by: 1)) { tick in
                if tick.date.timeIntervalSince(camera.lastSent) <= 2.5 {
                    Text("Agent sees · 1/s").font(.caption2.bold()).foregroundStyle(.white)
                        .padding(4).background(.black.opacity(0.65), in: Capsule())
                }
            }
            HStack {
                control("video.slash.fill", "Camera off", action: camera.toggle)
                Spacer()
                control("phone.down.fill", "End call", color: Theme.Colors.danger, action: end)
            }
        }
        .padding(2)
    }

    private func control(_ symbol: String, _ label: String, color: Color = .black.opacity(0.55),
                         action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).font(.footnote.bold()).foregroundStyle(.white)
                .frame(width: 34, height: 34).background(color, in: Circle()).frame(width: 44, height: 44)
        }
        .buttonStyle(.plain).accessibilityLabel(label)
    }
}
