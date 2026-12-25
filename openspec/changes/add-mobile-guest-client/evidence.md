# Mobile guest feasibility evidence

## Outcome

**A pilot that works on one phone, not a supported client.** The Android guest
app builds, joins a desktop-hosted room, records, and delivers its take to the
host on a Galaxy A15 (Android 16). Recovery after an offline take needed one
change to the presign route, described below. No auth policy or database schema
changed. Other phones, long sessions with a live conversation, headsets, and
phone calls are untested; the matrix at the end lists what remains.

## Resolved blocker: phone-only audio and terminal server recovery

**Update 2026-12-24:** reproduced on the A15 (phone offline mid-take, host stops,
the track is failed about 6 s later, and every upload attempt gets 409), then
fixed in the presign route. A final upload is now accepted for a track recovery
marked failed, provided its segment never completed and the session's files were
not purged. The final object stays create-only. A completed track, including one
rebuilt from chunks, is still protected. The compatibility test now asserts that
the late upload is accepted, and `tests/integration/upload-flow.test.ts` covers
it against real Postgres and S3-compatible storage.

Verified on the A15 the same day: the phone went offline 5 s into a take, the
host stopped, the server failed the track, and the phone's automatic upload
completed about 4 s after the connection returned (34.5 s file). A recording
retained for 22 hours then exposed a second gap: its 12-hour upload token had
expired and the app omitted the guest's sign-in, so the server answered 401. The
app now falls back to the sign-in, and that recording uploaded byte for byte.
The original finding follows.

The native prototype retains PCM on the phone and produces/uploads a final WebM
on stop. It does not yet send the browser recorder's periodic S3 chunk backups.

1. A segment older than the recovery quiet window has no S3 final/chunks.
2. `src/lib/recovery.ts`'s `recoverTrack` reaches `failed_no_chunks` and marks the
   logical track failed (including paths used by disconnected stopped-take
   recovery, finalize recovery, and the admin orphan sweep).
3. `src/app/api/upload/presign/route.ts` admits subsequent uploads only while
   track/segment statuses are `recording` or `uploading`. It rejects the retained
   recording's final PUT authorization with 409 after recovery made it terminal.
4. A valid retained upload token or guest cookie does not bypass that guard.

`tests/mobile/server-recovery-compatibility.test.ts` exercises the actual recovery
and presign functions with DB/S3 adapters mocked. It verifies authorization works
before no-chunk recovery and returns 409 afterwards under both auth modes. This
is a code-level contract demonstration, **not** a completed Android/service test.

Do not reopen terminal tracks indiscriminately or mislabel PCM as `.webm` to
work around this gate. Review a follow-on contract: explicit recoverable local
recording/upload ownership with safe server recovery fencing is the recommended
direction. Periodic compatible remote chunks may reduce risk but alone cannot
guarantee recovery after a wholly offline take. Preserve finalized-session
restrictions and immutable accepted artifacts in any follow-on design.

## Checks actually run

This table is from the first prototype, before an Android SDK was available. The
native build and unit tests have passed since; device results are further down.

| Check | Result and limit |
|---|---|
| Root `npm test` | Passed: 473 tests, 41 files, including 153 mobile protocol/coordinator/compatibility tests. Existing browser component tests use mocks, not a real mobile device. |
| Root `npm run typecheck` | Passed. Native app is excluded from the Next.js TS project and checked separately. |
| Root `npm run build` | Passed, with workspace-root inference and existing `jose` Edge API warnings. No media/service end-to-end proof. |
| Strict core TS with `--lib ES2020 --types node` | Passed without DOM/native imports. |
| `cd mobile && npm run typecheck` | Passed. |
| `cd mobile && npm test` | Passed: 6 mocked conversation ownership/cancellation tests. |
| `cd mobile && CI=1 npx expo install --check` | Passed with compatible pinned Expo dependencies. |
| `cd mobile && CI=1 npm run export:android` | Passed: Android JavaScript/Hermes bundle. Not a native compilation. |
| `cd mobile && CI=1 npm run prebuild:android` | Passed: Android configuration generated; local Expo module and LiveKit packages resolve in autolinking. |
| `cd mobile/android && ./gradlew :cozytrack-recording:testDebugUnitTest :app:assembleDebug --no-daemon` | Attempted with an isolated Gradle cache; blocked before Kotlin compilation: **SDK location not found**. Gradle 9.4.1 ran on the installed JDK 26. Native tests have not run. |
| `openspec validate add-mobile-guest-client --strict --no-interactive` | Passed. Artifact validity does not mean task/device completion. |

The strict core check command, from the repository root:

```sh
./node_modules/.bin/tsc --noEmit --strict --skipLibCheck \
  --target ES2020 --module ESNext --moduleResolution bundler \
  --lib ES2020 --types node mobile/src/core/*.ts \
  tests/mobile/protocol.test.ts tests/mobile/session-api.test.ts \
  tests/mobile/recording-coordinator.test.ts
```

`npm run test:integration`, `npm run test:browser`, actual cookie/room/server
roundtrips from Android, and physical-device tests were not run. No iOS build
or recording was attempted.

## Android mic level on a Galaxy A15 (2026-12-23)

Device: SM-A156U1, Android 16. One sound file played from a Mac at a fixed volume,
phone not moved between takes. Levels are dBFS from the uploaded track.

| Session mode and source | Mic Android opened | Speech RMS | Peak |
|---|---|---|---|
| Call mode, `VOICE_RECOGNITION` (before) | back | -48.8 | -28.2 |
| Normal mode, `VOICE_RECOGNITION` | bottom | -43.9 | -21.2 |
| Normal mode, `MIC` | bottom | -25.5 | -5.6 |
| Normal mode, `CAMCORDER` (chosen) | bottom and back | -26.0 | -10.9 |

A real voice in the chosen setup measured -23 LUFS with a -1.1 dBFS peak. The
listener judged it cleaner than `MIC`.

Still open:

- Other Android devices. Source gain and mic routing are vendor-specific, so the
  same source may differ on, for example, a Pixel. Repeat this comparison there.
- Echo when the guest uses the phone's speaker, now that call mode is off.
- Distortion with a louder or closer speaker: peaks were already near full scale.

## Locked phone and background, Galaxy A15 (Android 16), 2026-12-24

Local studio over Wi-Fi, automated host, debug build, all takes under a
minute except the 30 min one.

| Case | Before | After |
|---|---|---|
| Lock for ~16 s mid-take | First 11.8 s stranded on the phone, locked part never recorded, host got the last 15.0 s marked complete | One 42.3 s take, no silence |
| Lock for 30 min mid-take, reported to Android as unplugged, deep Doze forced from 8 min | Not run | One 1800.9 s take for 1801 s of wall clock, no silence below -85 dB, no room drop; **494 s from host stop to complete** |
| Host starts and stops while the screen is off | Not run | 10.0 s take uploaded before the phone was woken |
| Back mid-take | Left the room, take ended | Take continued, 9.5 s |
| Host starts a take while Recents is open | Not run | 8.9 s take, no disconnect |
| Host starts a take while a 50 s one is converting | Not tried on the phone; the recorder was blocked, and a unit test reproduced it | Both arrived: 50.5 s and 6.0 s |
| Leave mid-take, then lock | Not tried on the phone; the microphone stayed live until the upload ended | Left the room and microphone off within about 1 s; 42.7 s take sent with the screen off, then the service ended |
| Server unreachable when the host starts, back about 6 s later | Not tried on the phone; the start was never retried | Recording began within about 2 s of the server returning, in one segment |
| Upload limited to about 16 KB/s | Not tried on the phone; every upload was cut off at 90 s | 72.3 s take arrived 164 s after stop |
| App swiped away mid-take | Not run | Microphone off, room left, audio retained as interrupted |

The service alone was not enough. React Native runs JavaScript timers on screen
frames, and Android sent none to the hidden app (about 90 per second on screen,
0 on the home screen or locked). LiveKit timeouts then expired late and dropped
the room. `RoomFrames.kt` supplies a clock tick instead; the app's 5 s recording
check then ran at its normal rate in every state.

The 494 s is preparation on the phone: the upload itself took under 2 s on the
local network. Encoding runs at about 4x real time with the screen on or off
(20 s take: about 5 s, screen on), and only starts after the take stops.

That delay is [issue 230](https://github.com/pashafateev/cozytrack/issues/230).

Still open: the battery saver setting, a phone call, other devices.

## Remaining acceptance matrix

Device results are from one Galaxy A15 (Android 16) against a local studio.

| Gate | Current status |
|---|---|
| Native debug build and native storage/cookie unit tests | Pass: debug build and 18 native unit tests. |
| Guest invite, cookie renewal/restart, initial presign, LiveKit token | Invite, sign-in, presign and room join pass. Cookie renewal over a long session not run. |
| Native WebM/Opus accepted, downloaded, decoded, and multi-segment remuxed | Single-segment takes are accepted, downloaded and decoded. Multi-segment remux not run. |
| 20–30 minute local recording with simultaneous LiveKit conversation | 30 min locked take has the right length and no gaps. Drift, and a two-way conversation for that long, not run. |
| Network loss while capture remains local | Pass: offline 5 s into a take, 34.5 s file uploaded after reconnecting. |
| Interrupted upload/process kill/relaunch and explicit retry | Retry after failure and after token expiry pass. Swiping the app away keeps the take as interrupted; it does not upload by itself. |
| Host stop missed during room disconnect, then resume | Core snapshot/stop races tested; device/server path not run. |
| Background, lock, audio-focus interruption | Lock and background pass on one Galaxy A15 (above). A 30 min locked take passes. Audio-focus interruption not run. |
| Wired/Bluetooth route changes, unsupported sample formats | Not run; route-quality support must not be advertised yet. |

## Review follow-ups addressed in source

- Final PCM sync/close failures now produce an interrupted result, not normal
  automatic upload eligibility.
- Cancelled joins are invalidated after async boundaries; a microphone returned
  after conversation teardown is stopped instead of published. Mocked adapter
  tests cover these cases.
- Native error events are bound to a local recording ID so a delayed old event
  cannot stop a newer capture.
- Reconciliation GETs no longer block local/host stop; stale snapshots cannot
  resurrect capture. A cancelled server admission retains its returned identity
  and token instead of losing a server-created segment.
