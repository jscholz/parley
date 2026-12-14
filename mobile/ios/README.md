# Parley for iOS

The native iPhone client for the Parley proxy (SwiftUI, with a `UICollectionView` transcript). It replaced the
Capacitor shell on 2026-12-14; the last commit with that shell is tagged `cap-final`.

## Build and run

Open `ParleyNative.xcodeproj` in Xcode, pick the iPhone, Run. On first launch enter the Parley server address.
Bundle id `com.jscholz.parley.native`, team 7BWJRMNR96; push uses the development APNs environment.

Swift packages: MarkdownUI, WebRTC (stasel/WebRTC). Xcode fetches them on first build.

## Tests

The non-UI code in `ParleyNative/Core` is also a Swift package, so its tests run without a simulator:

```
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
swift test
```

## Layout

- `ParleyNative/Core/` — models, API client, stores, stream parsing, meeting ledger, artifacts, call logic (tested).
- `ParleyNative/Meetings/` — the meeting recorder and segment uploader (background URLSession).
- `ParleyNative/*.swift` — screens: chat list, transcript, composer, shelf (documents · pins · activity),
  settings, tasks, usage, skills, hands-free call.
- `ParleyNative/Theme.generated.swift` — generated from `design/tokens.json` by `npm run tokens`; do not edit.

## Launch arguments (simulator checks)

`-serverURL <url>`, `-openChat <n>`, `-drawer YES` (chat list), `-more YES -moreScreen <tasks|usage|skills|settings|documents|activity>`,
`-shelf documents`, `-appearance dark|light`, `-skipPush YES`, `-call YES` (starts a hands-free call).
