# Cozytrack native guest feasibility pilot

**Status: pilot, not supported mobile recording.** It works on one Galaxy A15;
other phones, phone calls, and headsets are untested. For the results and gaps, see
[`evidence.md`](../docs/mobile/evidence.md).
Do not use this build for irreplaceable recordings or distribute it as production
support.

## Scope and ownership

The desktop browser host creates the session/invite, starts/stops takes, and
finalizes the session. This client only joins an existing session as a guest. It
has no host login, Record, take mutation, invite creation, or session-finalize API.

- `src/core/` is DOM-free TypeScript: guest HTTP/control contracts, authoritative
  state reconciliation, and the local capture lifecycle (`RecordingCoordinator`,
  one per visit to a room). `RecordingSender`, one for the app's lifetime, owns
  every finished recording: it recovers and uploads them with or without a room.
- `src/native/conversation.ts` owns one user-provided WebRTC microphone source and
  lends its publication to LiveKit. Network publication teardown must not stop
  that source. Physical Android capture continuity remains a device test.
- `modules/cozytrack-recording/` is a local Android Expo module. It listens to
  LiveKit's native PCM dispatcher, rather than opening a second recorder/mic.
  PCM is written on a bounded worker queue into app-private, non-backed-up files,
  with periodic sync and a final checked drain/sync. PCM/audio never crosses the
  JavaScript bridge.
- While a take is captured, a low-priority background thread reads the PCM
  back from disk and uses Android MediaCodec/MediaMuxer to build mono 48 kHz
  WebM/Opus at a requested 256 kbps, so that little is left to convert after
  stop. The capture never depends on it: if that conversion fails, or the app
  is killed mid-take, the same conversion runs from the retained PCM before
  upload. Unsupported capture formats, codec absence, stalled callbacks, queue
  overflow, and final sync failures interrupt recording instead of silently
  declaring success.
- Local PCM, final media, identifiers, and the upload-scoped capability remain
  until verified server completion or explicit discard. Finished recordings are
  uploaded automatically, also after a restart. Interrupted files are only
  uploaded when the guest asks.
- The native HTTP adapter keeps HTTP-only guest cookies out of JavaScript, stores
  them privately without OS backup, rejects API redirects/foreign origins, and
  uses a separate cookie-free client for presigned file PUTs.

The local native API is pinned to `@livekit/react-native` 3.1.0 and its WebRTC
dependency. Revalidate dispatcher behavior and single-source ownership before
upgrading. React Native SDK globals do not provide a disk recorder or a
WebM encoder automatically; the SDK's PCM `MediaRecorder` shim is not used.

`patches/@livekit+react-native+3.1.0.patch` (applied by `postinstall`) opens the
shared mic as `CAMCORDER` with Android's hardware AEC/NS effects off. Call mode has
to be turned off in two places: `audioType: "media"` in `app.config.ts` (playback),
and `AudioSession.configureAudio` in `src/native/conversation.ts` (the session, which
otherwise defaults to call mode with speakerphone). On a Galaxy A15, call mode
recorded from the back mic at one low gain for every source, about 23 dB quieter;
the `VOICE_COMMUNICATION` source also band-limited the take and gated its noise
floor. Other Android devices have not been measured.

Unit tests guard both settings, but only a phone shows which mic Android really
opens. After upgrading LiveKit or changing audio code, join a room in the app with
the phone attached and run `scripts/check-android-mic.sh`.
The take is therefore raw: no echo cancellation or noise
suppression, so headphones are required and denoising belongs downstream. Any
live-feed processing must use WebRTC's software APM, which runs after the recorder's
tap. Creating or updating the patch under npm 12 needs
`npm_config_allow_remote=all npx patch-package @livekit/react-native --exclude '^android/build/|package\.json$'`.

The same guest protocol/interfaces can support later iOS work. **There is no iOS
recorder, durable store, or acceptance claim in this change.**

## Development checks

Install the root package to run protocol/server regressions, then the independent
mobile package. The mobile dependency tree/React version is intentionally separate
from the Next.js application.

```sh
# Repository root
npm ci
npm test -- tests/mobile
npm run typecheck

cd mobile
npm ci
npm run typecheck
npm test
CI=1 npx expo install --check
CI=1 npm run export:android
CI=1 npm run prebuild:android
```

`export:android` bundles JavaScript/Hermes; `prebuild:android` generates native
project configuration. **Neither compiles Kotlin, executes the native recorder,
nor proves recording quality.** Generated `android/`, caches, dependencies,
and bundles are ignored; edit the local Expo module/config, not generated files.

With the Android SDK (including the versions requested by Expo), compatible JDK,
and an attached device/emulator available:

```sh
# mobile/
npm run prebuild:android
cd android
./gradlew :cozytrack-recording:testDebugUnitTest :app:assembleDebug --no-daemon
cd ..
npm run android
```

The native unit tests cover manifest atomic replacement/path safety, private
cookie persistence, cookie-free uploads, and redirect/origin rejection. They also
run whole captures with stand-in samples and a stand-in encoder, to cover
converting a take while it records. They are separate from the mocked JavaScript
adapter tests. A development build is required; Expo Go cannot load this custom
native module.

Android's real Opus encoder does not run in those tests. It is covered by tests
that need an attached phone (or emulator) with USB debugging on; CI only compiles
them. They check that a finished recording, and one that grows while it is
converted, each become a single 48 kHz mono Opus track of the same length, and
that five minutes of audio convert at least twice as fast as they were recorded
(the Galaxy A15 manages about 4x):

```sh
# mobile/android
./gradlew :cozytrack-recording:connectedDebugAndroidTest --no-daemon
adb logcat -d -s CozytrackEncodeTest   # measured conversion time and durations
```

The report is written to
`modules/cozytrack-recording/android/build/reports/androidTests/connected/debug/`.

## Connect to a controlled test room

1. Start the existing Cozytrack services and browser host; create a test session
   and guest invite there.
2. In the mobile development build enter the trusted API origin, the operator's
   trusted `wss://` LiveKit server URL, the invite URL from that same API origin,
   and a guest display name. The current token endpoint does not return the
   LiveKit URL, so this pilot asks for it explicitly.
3. Grant microphone access. Use wired headphones initially; built-in speakers,
   Bluetooth routing, actual processing quality, and interruptions require
   separate device evidence.
4. Only the desktop host controls recording. The phone may be locked or in
   another app. The app polls authoritative take state in addition to receiving room controls, so a missed control is not its sole lifecycle authority.
5. Leave the room using the client control. Local capture is finalized/retained
   before its shared microphone is released. A failed transfer retains local
   recovery state and is tried again (see "Sending recordings" below); it must
   not be mistaken for a complete participant track.

For local Android testing only, generate a debug build with
`COZYTRACK_MOBILE_DEV_HTTP=1 npm run prebuild:android`. Both API and LiveKit permit
insecure connections only to loopback/emulator addresses in development. For an
attached Android device, `adb reverse tcp:3001 tcp:3001`,
`adb reverse tcp:7880 tcp:7880`, and (when using local MinIO)
`adb reverse tcp:9000 tcp:9000` allow the usual localhost URLs. Generate the invite
on the same localhost origin configured in the client. Production requires
HTTPS/WSS; do not put credentials in source files or logged URLs.

The last API origin, LiveKit URL, session ID, and name are remembered privately for
rejoin. Invite/room tokens are not stored in those preferences. Guest cookies and
recording-scoped upload tokens have server-defined expiry; local retention does
not extend upload authorization indefinitely.

## Limitations and recovery

- This prototype writes raw PCM locally during capture and uploads the final
  WebM after stop. It **does not yet stream crash-safety WebM chunks to S3** as the
  browser recorder does. Server-side orphan recovery cannot recover phone-only
  audio. A 30-minute PCM16 mono 48 kHz take uses about 173 MB of PCM on disk.
  Android's WebM writer keeps an audio-only file in memory until the take ends
  and writes it out then, so the converted audio also takes about 58 MB of memory
  per 30 minutes (256 kbps) while recording, and the same on disk afterwards.
- The take is converted to WebM while it records, so only its last moments are
  left to convert after stop. Before this, conversion started after stop and ran
  at about 4x real time on the Galaxy A15, so a 30 minute take reached the host
  about 8 minutes late
  ([issue 230](https://github.com/pashafateev/cozytrack/issues/230)).
  Measured on the Galaxy A15 on 2026-12-27: a 30 minute take recorded with the
  screen locked was complete on the host 2.9 seconds after the host pressed stop.
  The converted file was ready about 1 second after the capture closed (under
  0.1 seconds for takes of 15 to 30 seconds), and had every 20 ms of the take.
- If converting while recording fails, or the app is killed mid-take, the take is
  converted from the retained PCM before upload instead. That conversion still
  runs at about 4x real time on the Galaxy A15 (five minutes of audio in 74 to
  83 seconds), so a 30 minute take recovered this way takes about 8 minutes to
  convert.
- The conversion does not hold up anything else: the host can start another take
  meanwhile, and leaving the room turns the microphone off at once. After leaving,
  a "Sending your recording" notification stays until that attempt has succeeded
  or failed. Closing the app before then keeps the audio on the phone; it is
  sent the next time the app is opened.
- Server recovery can mark a quiet track failed before this client uploads its
  retained media. The server still accepts the full recording afterwards, unless
  the session's files were purged. The phone must be running against a server
  that includes that change.
- While the guest is in a room, a microphone foreground service and its "Connected
  to the studio" notification keep recording and the connection going with the
  phone locked or another app open. Verified on one Galaxy A15 only, in takes
  of up to 30 minutes. Android skips the notification if the guest refuses it.
- If Android refuses that service, the app says so and backgrounding interrupts
  capture as before: audio is retained and marked interrupted, not uploaded as a
  complete take, and resuming can begin a new segment.
- Back hides the app and keeps recording. Swiping the app away leaves the room,
  turns the microphone off, and retains the audio as interrupted.
- Capture is limited to observed 48 kHz mono PCM16 for this spike. A route that
  changes format fails closed and leaves recovery evidence.
- SDK source ownership guards do not prove the underlying Android audio device
  continues capture after LiveKit loses its final sender. Test actual network
  loss and compare saved duration/content; a silent or truncated recording is a
  failed feasibility gate, not acceptable degradation.
- A cancelled admission can leave a retained no-audio marker because the current
  server has no guest segment-cancel API. It is not uploaded/completed with fake
  audio. A guest can explicitly discard its local marker; server cleanup remains
  the host/operator's existing responsibility.
- Uninstalling/clearing app data deletes the only local copy of any unuploaded
  recording. No OS backup, audio export/share feature, or app-store release is
  included.

### Sending recordings

Run on the Galaxy A15 on 2026-12-27: a recording stopped while the server was
unreachable was sent 2 seconds after the server came back, without rejoining
the room; one left unsent when the app was closed was sent 5 seconds after the
app was reopened, without joining; and a cut-short recording was sent with
Retry from the join screen. The later retry delays, the 12-attempt limit,
expired sign-in and refusals have not been run on a phone; they are covered by
the core tests in `tests/mobile/recording-sender.test.ts` only.

- Sending does not need the room, the call, or microphone permission. One
  sender runs for as long as the app is open. It starts when the app starts, and
  is woken when the app returns to the front, the room reconnects, the guest
  signs in, and the guest leaves the room.
- Each time it starts or is woken it first recovers what a closed app left
  behind, then sends every finished recording. A recording is never sent twice
  at once: Retry during an automatic attempt joins that attempt.
- The phone keeps its copy until the server confirms the recording is complete
  and the answer names this recording's track, session, take and participant.
- A failed attempt is repeated after 5 s, 15 s, 45 s, 2 min, and then every
  5 min, for at most 12 attempts per recording. This covers a lost connection, a
  busy server (5xx, 408, 429), and failures on the phone such as conversion.
  After the 12th the recording waits until the sender is woken or the guest
  presses Retry; either starts the count again. Nothing is counted across
  restarts.
- Automatic attempts only happen while the app is running. Android pauses the
  app's timers in the background unless the guest is in a room, so a recording
  that failed after leaving is tried again when the app is back in front.
- **Retry** works without joining a room, as long as the phone is still set up
  for the recording's server, which is the last one the guest joined. A
  recording made on another server waits, without using up attempts, until the
  guest joins a session on that server again.
- **Expired sign-in.** A recording's upload token lasts 12 hours. After that the
  guest's sign-in for the same session is used. If that has expired too (401),
  the app tells the guest to join the session again with a fresh invite, and
  stops trying that recording by itself until the guest has signed in again or
  the app is restarted. Retry stays available.
- **Refused by the studio** (403, 404, 409, or another 4xx). The recording is
  kept, marked as refused, and not sent again automatically, also after a
  restart. Retry may still try.
- **Refused because the take is already complete or closed** (409 when asking for
  an upload link). The studio may already have the audio: this happens when
  storage accepted the upload, the phone never got the answer, and server
  recovery then completed the segment. The same answer is given when the take
  was completed without this recording. The phone cannot tell the two apart:
  `/api/upload/complete` marks a segment complete whether or not its audio
  arrived, and reports the whole track, so asking it would not confirm anything
  and could lead the phone to delete the only copy. The phone therefore keeps
  the recording, says the studio may already have it, and leaves the decision to
  discard it to the guest.
- **Cut-short recordings** (the app was closed during a take, capture was
  interrupted, or the app had to measure the audio itself) may be incomplete.
  They are only sent when the guest presses Retry, and are not retried
  automatically if that attempt fails. Whether they should be sent
  automatically is undecided; see
  [issue 234](https://github.com/pashafateev/cozytrack/issues/234).
- Discard is refused while a recording is being sent or captured.

Device checks and their results are tracked in the
[evidence document](../docs/mobile/evidence.md).
