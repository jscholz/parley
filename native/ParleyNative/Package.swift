// swift-tools-version: 6.0
// The app's non-UI code (models, API client, stores, stream parsing) as a package, so its tests run with
// `swift test` on a Mac in seconds, with no simulator. The Xcode app target compiles the same files directly.
import PackageDescription

let package = Package(
    name: "ParleyCore",
    platforms: [.macOS(.v14), .iOS(.v18)],
    targets: [
        .target(name: "ParleyCore", path: "ParleyNative/Core"),
        .testTarget(name: "ParleyCoreTests", dependencies: ["ParleyCore"], path: "Tests/ParleyCoreTests", resources: [.copy("Fixtures")]),
    ],
    swiftLanguageModes: [.v5]
)
