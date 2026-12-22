# Pushing media to the chat client (agent-side how-to)

Any agent running on the Parley host — a Hermes plugin session, the
claude-code backend, openclaw, or anything that can `curl` the Parley
server — can push a produced media file (video, audio, image) into the
chat UI. The lane is deliberately backend-agnostic: the media
*reference* rides plain reply text, so no per-backend envelope support
is needed.

Both registration endpoints require a direct loopback connection and a JSON
body of at most 16 KiB. Use the local proxy port even when the chat UI uses
a public URL. For Hermes, check `PARLEY_PROXY_ORIGIN` and any legacy
`SIDECLAW_URL` override. Forwarded requests are refused.

## Two steps

1. **Register the file** (returns a servable URL):

```bash
curl -s -X POST http://127.0.0.1:3001/api/parley/media/register \
  -H 'content-type: application/json' \
  -d '{"path": "/tmp/render/my-cut-v1.mp4"}'
# → {"id":"3fa9c2…","url":"/api/parley/media/3fa9c2….mp4",
#    "mime":"video/mp4","size":26337133,"filename":"my-cut-v1.mp4"}
```

2. **Reference it in your reply** using markdown image syntax (yes,
   image syntax for video too — the client classifies by extension):

```
Rough cut is ready: ![The proposed X edit](/api/parley/media/3fa9c2….mp4)
```

The client renders an inline card: `<video controls playsInline>` for
video extensions, `<img>` otherwise. Site-relative URLs are resolved
against the API origin client-side, so the same reply works in the
browser PWA and the Capacitor iOS shell.

## Rules and limits

- **Registered ids only are served.** `GET /api/parley/media/<id>`
  never takes a path; registration is the only mint.
- **Allowed roots**: `$HOME` and `/tmp` by default
  (`PARLEY_MEDIA_ROOTS=path:path` to override). Symlinks are resolved
  *before* the check, and any dotfile path component is rejected —
  `~/.ssh`, `~/.hermes` and friends are never servable.
- **Known media extensions only**: mp4 m4v mov webm m4a mp3 wav ogg
  jpg jpeg png gif webp. This is a media lane, not a file server.
- **Files must outlive the chat message.** The registry persists across
  server restarts (`~/.parley/media-registry.json`), but if the file
  itself vanishes (e.g. `/tmp` cleared on reboot) the link answers
  `410 Gone`. Park anything worth keeping somewhere durable — just
  remember the user may not want large binaries inside auto-committed
  repo trees.
- **iOS/WKWebView**: use H.264/AAC MP4 for video (ffmpeg's default);
  streaming is Range-based so scrubbing works everywhere.
- Cards attach to the **live** reply. Like all inline cards today they
  are not re-parsed from history on reload — the link text remains in
  the transcript and can be re-opened from there (known limitation,
  shared with image/YouTube cards).

Server implementation: `proxy/parley/media.ts` (registry + Range
streamer). Client classification: `src/cards/fallback.ts` (markdown
image → video/image card by extension), `src/cards/kinds/video.ts`.

## Any other file: the attachment lane (2026-10-08)

The media registry is a *media* lane and refuses documents on purpose
(it serves inline; an inline .html/.svg is scriptable). For everything
else — decks, PDFs, spreadsheets, zips, code — use the **attachment**
lane, which serves download-only (`Content-Disposition: attachment`,
`nosniff`, octet-stream for unknown types) and renders as a card with a
**Download** button:

```bash
curl -s -X POST http://127.0.0.1:3001/api/parley/attachments/register \
  -H 'content-type: application/json' \
  -d '{"path": "/tmp/out/redacted v3.pptx"}'
# → {"id":"a1b2…","url":"/api/parley/attachments/a1b2…/redacted%20v3.pptx",
#    "mime":"application/vnd.openxmlformats-…presentation","size":1258291,"filename":"redacted v3.pptx"}
```

Reference it as a plain markdown **link** (not image syntax):

```
Corrected deck: 📎 [redacted v3.pptx (1.2 MB)](/api/parley/attachments/a1b2…/redacted%20v3.pptx)
```

The hermes plugin does this for you: a `MEDIA:/abs/path` tag whose file
the media lane refuses is registered here automatically and delivered as
`📎 [name (size)](url)` — the "⚠️ Couldn't deliver the file attachment"
notice now only appears when the path is outside the allowed roots or the
proxy is down. Same roots/dotfile/symlink rules as media; size cap 500 MB
(`PARLEY_ATTACHMENT_MAX_MB`). Under the CAP shell the Download button opens
the URL in the OS browser (WKWebView cannot save files itself).
