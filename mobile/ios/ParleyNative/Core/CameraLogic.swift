import CoreGraphics
import Foundation

/// One sequence for permission, first start, switches, camera off and call teardown.
struct CameraGeneration {
    private var current = 0
    mutating func begin() -> Int { current += 1; return current }
    mutating func stop() { current += 1 }
    func accepts(_ token: Int) -> Bool { token == current }
}

enum CameraPause {
    case interruption, background
    enum Event { case inactive, background, active, interrupted, interruptionEnded }
    enum Action { case none, pause, suspend, resume }

    static func action(_ event: Event, paused: CameraPause?, wanted: Bool, live: Bool, current: Bool) -> Action {
        guard wanted, live, current else { return .none }
        switch event {
        case .inactive: return .none
        case .background: return paused == .background ? .none : .suspend
        case .interrupted: return paused == nil ? .pause : .none
        case .interruptionEnded: return paused == .interruption ? .resume : .none
        case .active: return paused == nil ? .none : .resume
        }
    }
}

enum CameraFrames {
    static let backlogLimit = 256 * 1024
    static let off = Data(#"{"type":"live-camera-off"}"#.utf8)
    static let pieceLength = 16_000

    static func pieces(_ jpeg: Data, id: Int) -> [Data] {
        let bytes = jpeg.base64EncodedData()
        let count = max(1, (bytes.count + pieceLength - 1) / pieceLength)
        return (0..<count).map { part in
            let start = part * pieceLength
            let end = min(start + pieceLength, bytes.count)
            // Base64 is JSON-safe ASCII. Keep slashes unescaped so pieces stay bounded.
            let fragment = String(decoding: bytes[start..<end], as: UTF8.self)
            return Data(#"{"type":"live-frame","id":\#(id),"part":\#(part),"parts":\#(count),"data":"\#(fragment)"}"#.utf8)
        }
    }

    /// Center-crop very wide sensors just enough to meet both limits without stretching.
    static func outputSize(_ input: CGSize) -> CGSize {
        let long = max(input.width, input.height)
        let short = min(input.width, input.height)
        guard short > 0 else { return .zero }
        let scale = min(1, max(768 / long, 448 / short))
        return CGSize(width: min(768, (input.width * scale).rounded()), height: min(768, (input.height * scale).rounded()))
    }
}

struct SelfViewArea {
    enum Corner: String, CaseIterable { case topLeft, topRight, bottomLeft, bottomRight }
    let bounds: CGRect
    let size: CGSize

    /// The caller supplies the keyboard- and safe-area-adjusted viewport, excluding the composer.
    init(viewport: CGSize, minimized: Bool, card: CGSize = CGSize(width: 120, height: 180)) {
        let free = CGRect(x: 12, y: 12, width: max(0, viewport.width - 24), height: max(0, viewport.height - 24))
        bounds = free
        let compact = minimized || free.height < card.height || free.width < card.width
        let side = min(56, free.width, free.height)
        size = compact ? CGSize(width: side, height: side) : card
    }

    func clamp(_ p: CGPoint) -> CGPoint {
        CGPoint(x: max(bounds.minX, min(p.x, bounds.maxX - size.width)),
                y: max(bounds.minY, min(p.y, bounds.maxY - size.height)))
    }

    func position(_ corner: Corner) -> CGPoint {
        clamp(CGPoint(x: corner == .topLeft || corner == .bottomLeft ? bounds.minX : bounds.maxX,
                      y: corner == .topLeft || corner == .topRight ? bounds.minY : bounds.maxY))
    }

    func nearest(_ point: CGPoint) -> Corner {
        let left = point.x + size.width / 2 < bounds.midX
        let top = point.y + size.height / 2 < bounds.midY
        return top ? (left ? .topLeft : .topRight) : (left ? .bottomLeft : .bottomRight)
    }
}
