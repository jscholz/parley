# Parley Meet (macOS) — capture spike

Stage 1 of the Mac meeting companion: prove that a Mac can capture the microphone and the computer's
audio as two separately timestamped tracks. **Nothing leaves the Mac** — there is no networking in this
build. Requires macOS 15+ (process taps exist from 14.2).

## Run

Open `ParleyMeet.xcodeproj` in Xcode and press ⌘R. Run it from Xcode (or from the built `.app`), not from
a terminal: macOS attributes the permission prompts to whatever launched the process.

1. **Start capture.** macOS asks for the microphone, then for "record audio from other apps" (system audio).
2. **Play test speech** stands in for the far side of a call (the system voice, from a separate process).
   Talk over it. The two meters should move independently.
3. **Stop.** The app lines both tracks up on one clock and writes
   `stereo-mic-left-computer-right.m4a` — the shape a Parley segment would carry — and reports how much of
   the computer's sound the microphone heard (near 0 with headphones; high on speakers = echo).

Files: `~/Library/Application Support/ParleyMeet/spike/<time>/` — `mic-N.caf`, `system-N.caf` (as
captured; a new part per device change), `diagnostics.jsonl`, `summary.json`, the stereo file.

## What to try

| Test | Expect |
|---|---|
| Speakers, echo cancelling off | both meters move; bleed correlation high |
| Speakers, echo cancelling on | bleed correlation drops if Apple's canceller hears other apps' audio |
| Headphones | bleed near 0 |
| Deny a permission, then grant it in System Settings | the denied source says so; the other keeps recording |
| Plug/unplug headphones or switch input mid-capture | a new part opens; the log names the device; no crash |
| Join a call in Zoom / Meet / Teams while idle | "Apps using the microphone now" names the app |

## Layout

- `SystemAudioTap.swift` — Core Audio process tap → private aggregate device → callback.
- `MicCapture.swift` — AVAudioEngine on the default input; optional voice processing.
- `Track.swift` — per-source part files with first-frame host time, gap and silence accounting.
- `StereoExport.swift` — common timeline, stereo AAC, bleed correlation.
- `CoreAudioSupport.swift` — property readers, host clock, which apps have the mic open.

Public Apple APIs only; no private TCC calls.
