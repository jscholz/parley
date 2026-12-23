# Mac bootstrap — building the iOS app

The iPhone app is native Swift in `mobile/ios/` (see `mobile/ios/README.md`). It talks to the Parley proxy over
HTTP and SSE; nothing from `src/` is bundled into it, so web changes reach the phone without an app rebuild.

The Capacitor shell this file used to describe was removed on 2026-12-14. The last commit that has it is tagged
`cap-final` (`git checkout cap-final -- mobile capacitor.config.ts scripts/build-cap.mjs` brings it back). An
already-installed copy keeps working against the server until it is deleted from the phone.

## One-time

1. Xcode from the App Store; accept the licence (`sudo xcodebuild -license accept`).
2. Sign in with an Apple ID for your signing team (Xcode › Settings › Accounts). Accept any pending Apple Developer
   Program licence at developer.apple.com/account, or signing fails with "PLA Update available".
3. `git clone` the parley repo (or `git pull` an existing clone) and open `mobile/ios/ParleyNative.xcodeproj`.

## Build and run

Pick the iPhone as the destination and press ⌘R. Xcode fetches the Swift packages (MarkdownUI, WebRTC) on the first
build. On first launch the app asks for the server address (the same one the web app uses).

After a `git pull`, ⌘R again. If the pull is refused because Xcode reformatted the project file, commit or discard
Xcode's change first (`git checkout -- mobile/ios/ParleyNative.xcodeproj`).

## Tests without a simulator

```
cd mobile/ios
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
swift test
```
