# Parley Native (spike)

A native iOS client for the Parley proxy, built to answer one question: does a native transcript on real chats
feel like a first-class app? It installs beside the Capacitor app (`com.jredacted.parley.native`) and changes nothing
on the server.

Stage 1 (this commit): chat list and transcript, read-only, painted from an on-device cache first.
Next: live streaming (stage 2), composer and sending (stage 3). Not in scope: voice, recorder, settings, push.

Run: open `ParleyNative.xcodeproj` in Xcode, pick the iPhone, Run. On first launch enter the Parley server address.

- SwiftUI for navigation and rows; the transcript list is a `UICollectionView` (`TranscriptList.swift`) because a
  SwiftUI lazy stack would not open reliably at the bottom. Markdown is MarkdownUI.
- `-serverURL <url> -openChat <n>` on launch skips setup and opens the n-th chat (used for simulator checks).
