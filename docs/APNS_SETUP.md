# Native push for the iOS app (APNs) — setup

Goal: **install → enable → receive.** The installed Parley app on the
iPhone gets the same notifications the PWA gets (replies, approvals,
cron results), delivered by Apple Push (APNs). Web Push keeps working for
browsers; APNs is a second lane the server fans out to.

Three one-time steps happen outside this repo. Everything else is code.

## 1. Create an APNs key (Apple developer portal, ~3 minutes)

1. https://developer.apple.com/account/resources/authkeys/list → **+**
2. Name it `Parley APNs`, tick **Apple Push Notifications service (APNs)**, Continue, Register.
3. **Download** the `AuthKey_XXXXXXXXXX.p8` — Apple lets you download it exactly once.
   Note the **Key ID** (10 characters) shown on that page.
4. Your **Team ID** is at https://developer.apple.com/account → Membership details
   (also in Xcode → Signing).

One key serves every app on the team and never expires — no yearly renewal.

## 2. Put the key on the proxy host and configure

```
scp AuthKey_XXXXXXXXXX.p8 server:~/.hermes/apns/     # any path; keep it 0600
```

In `~/.hermes/.env` (the hermes plugin sends the pushes):

```
APNS_KEY_P8_PATH=/home/user/.hermes/apns/AuthKey_XXXXXXXXXX.p8
APNS_KEY_ID=XXXXXXXXXX
APNS_TEAM_ID=XXXXXXXXXX
APNS_BUNDLE_ID=com.example.parley.native
APNS_ENV=sandbox          # Xcode dev builds; "production" for TestFlight / App Store
```

Restart the gateway (`systemctl --user restart hermes-gateway`, idle first).
`APNS_ENV` matters: a dev build's token only works against the sandbox
gateway and vice versa (Apple answers `BadDeviceToken` otherwise).

## 3. Build the app (Mac)

The native app (`mobile/ios`, see `docs/MAC_BOOTSTRAP.md`) carries the Push
Notifications capability and the `remote-notification` background mode.
Build it from Xcode onto the phone. It registers on launch
(`ParleyNative/Push.swift`) and sends its own bundle id with the token, so
its pushes go out on its own topic even when `APNS_BUNDLE_ID` names another
app on the same team.

## 4. Allow notifications

Allow notifications when the app asks; it registers with APNs and posts
its device token to the proxy. That's it.

## How it works (for maintainers)

- **Client**: the native app (`mobile/ios/ParleyNative/Push.swift`,
  `ParleyAPI.subscribePush`) posts `{platform:"ios", token, bundle_id}` to
  `subscribe-native`. The web PWA uses Web Push only.
- **Server**: the hermes plugin stores tokens in `parley.db`
  (`push_native_tokens`) and sends over APNs HTTP/2 with an ES256
  provider token (`backends/hermes/plugin/parley_apns.py`). Dead tokens
  (`BadDeviceToken`, `Unregistered`) are pruned on the wire, like web
  push 410s. Mutes, quiet hours and kind filters apply identically.
- **Proxy**: `/api/parley/notifications/subscribe-native` and
  `unsubscribe-native` forward to the plugin.
- **Server-originated alerts**: the capture stall warning ("… may not be
  recording", `proxy/parley/capture.ts`) is posted to the plugin's
  `/v1/push/system`, which delivers it verbatim to every web subscription
  AND every APNs token, bypassing mutes / kind filters / engagement — it
  is the one notification whose job is to reach a phone whose page may be
  frozen. The proxy's own web-push store is only used when the plugin
  does not own push. Delivery is audited per capture as `stall-push`.
