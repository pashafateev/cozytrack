# Design

## Context

See `proposal.md` for motivation and scope. Cozytrack's durable recording behavior is currently browser-only: `CozyRecorder` consumes a browser `MediaStream` through RecordRTC, browser backup uses OPFS with IndexedDB fallback, and the studio combines capture, Web Audio processing, LiveKit components, and DOM UI. The server-side protocol is already independent of that UI: host-controlled recording takes, participant tracks/segments, presigned direct uploads, completion, and recording-scoped upload tokens are durable APIs.

The existing `RecordingLifecycleController` isolates useful behavioral rules—local persistence before upload, per-slot finalization, upload drain before completion, and retained recovery copies—but its concrete `MediaStream` and `Blob` interfaces are browser-specific. Existing session authentication is cookie-based, and current client helpers assume relative same-origin API URLs.

## Goals / Non-Goals

**Goals:**

- Deliver an Android-first guest feasibility client with shared, platform-neutral TypeScript orchestration boundaries for a later iOS client.
- Reuse the current server take/track/segment/upload protocol without granting mobile host authority or rewriting browser recording.
- Make local durability, restart recovery, reconnect reconciliation, output-format compatibility, and microphone ownership explicit acceptance gates.
- Keep native implementation isolated so browser behavior and desktop-host workflows remain unchanged.

**Non-Goals:**

- A mobile host, session administration, invitation management, finalization, downloads, two-channel capture, or browser UI port.
- A promise of background, locked-screen, Bluetooth-route, or iOS recording continuity before device evidence exists.
- Changing server media format, authentication, or recording contracts speculatively to fit an unproven native recorder.
- Replacing LiveKit, direct-to-S3 upload, or the browser client.

## Decisions

### 1. Use a separate Android-first React Native guest application with shared protocol boundaries

Create a dedicated mobile application rather than embedding the browser studio. Keep screen/UI orchestration and protocol state platform-neutral where practical; isolate Android/iOS-specific capture, durable-file, audio-session, and lifecycle code behind interfaces. Android is the only acceptance target for this change; iOS is preserved as a future implementation target, not a release commitment.

The application has five explicit boundaries: `SessionApi` for authenticated absolute-URL requests, `ConversationTransport` for room audio/control, `LocalRecorder` for capture output, `LocalRecordingStore` for durable files/manifests, and `RecordingCoordinator` for take/segment/upload/recovery state.

**Alternative:** package the existing Next.js page in a WebView. Rejected because its RecordRTC, OPFS/IndexedDB, DOM, and browser media assumptions preserve the unsupported mobile-browser path rather than proving native reliability.

### 2. Preserve the server protocol and make the desktop host authoritative

The native guest uses existing guest admission, LiveKit token issuance, recording-state reads/status reports, presign, direct upload, and completion routes. It never invokes host-only start/stop/finalize behavior. On control-message loss or reconnect it reads authoritative recording state; a currently active take creates an associated new segment rather than a new take.

**Alternative:** add a mobile-specific lifecycle API. Rejected for the feasibility pilot because the existing take/segment protocol already describes the needed ownership and reconnect behavior; a new API would obscure rather than test compatibility.

### 3. Treat native authentication as a compatibility gate, not an implicit rewrite

`SessionApi` owns the configured API origin and a native cookie/session jar. The spike must prove guest invite acceptance, subsequent authenticated requests, LiveKit token acquisition, initial presign, and post-restart behavior with the current cookie-based server contract. Recording-scoped upload tokens are retained with a local recording only for their existing limited upload purpose.

If native cookie handling cannot safely satisfy the current flow, stop at that evidence and create a separate proposal for an additive native credential contract. Do not expose cookie values to application JavaScript or replace session authorization with an ad hoc client-held secret.

### 4. Make local storage the source of recovery truth until verified remote completion

The mobile store persists a manifest before capture is considered recoverable, commits media data locally before scheduling each remote upload, and records upload/finalization state durably. A successful final artifact accepted by the existing completion endpoint is the only automatic cleanup condition. Startup scans incomplete manifests before normal recording actions, preserving session, take, logical-track, and segment identifiers for safe retry.

Native implementation may use durable files rather than browser blobs/chunk stores, but it must preserve the ordering and cleanup invariants. It must not assume an OS will continue uploads or recording while suspended.

### 5. Make one audio-capture owner an acceptance condition

The mobile app must designate one native capture/audio-session owner. It must prove that its path can feed durable local recording and LiveKit publication—or coordinate those functions safely—without two independent microphone owners, duplicate capture, or a fallback that sacrifices saved audio. If that cannot be demonstrated, the pilot stops rather than shipping separate competing recorder and LiveKit microphone paths.

**Alternative:** start independent native record and LiveKit microphone captures. Rejected because the browser implementation's shared capture/processing graph cannot establish that concurrent native microphone ownership is safe.

### 6. Treat artifact format as a compatibility gate

The pilot first produces an artifact accepted by the current presign/completion/materialization path. It does not change the server's WebM-oriented object or processing contract merely to accommodate a platform-default native format. A demonstrated incompatible recorder output is a decision point for a separate additive format/materialization proposal.

## Risks / Trade-offs

- **Native media output is incompatible with the current artifact path** → Verify a complete downloaded track early; do not conceal a new format under the existing object naming/content contract.
- **Audio-session contention degrades capture or room audio** → Test a single ownership path through route changes, interruptions, and long calls; stop the pilot if saved audio is not reliable.
- **Process death loses queued media or authorization** → Persist manifests and retry state before network work; exercise force-stop/relaunch recovery.
- **Cookie-based guest sessions do not work reliably in the chosen native HTTP stack** → Treat it as a compatibility failure and propose a scoped additive credential flow separately.
- **Background/lock behavior differs by device or OS** → Measure and disclose observed behavior; do not advertise continuity without evidence.
- **Shared application shape hides Android-only dependencies** → Keep native bridges behind the five boundaries and require an iOS implementation to satisfy the same behavioral spec later.

## Migration Plan

1. Add the standalone mobile application and contracts without changing browser routes, database schema, or host workflow.
2. Implement and test guest admission, room control, local durable capture, upload, and restart/reconnect recovery against local services.
3. Run the Android device evidence matrix and record artifact, interruption, connectivity, and audio-ownership results before offering the pilot beyond controlled testing.
4. Keep the mobile client clearly marked as a pilot until every feasibility requirement passes. Rollback consists of withholding the native client; existing browser and server behavior require no data migration or API rollback.

## Feasibility findings during apply

The prototype uses a separate Expo development build, a user-provided LiveKit
microphone track, and an Android native PCM listener attached to LiveKit's
capture dispatcher. It persists PCM privately and retries MediaCodec/WebM
encoding from disk. This is the proposed shared-capture mechanism, not proof of
quality, underlying audio-device continuity, or iOS viability. A microphone
foreground service holds capture and the room while the guest is off screen; it
is measured on one device so far (see `evidence.md`). If Android refuses it,
backgrounding interrupts local capture.

Apply is paused: native build/device checks require an Android SDK/device, and
the final-only local-file approach has exposed a server-contract gate. Existing
orphan recovery marks quiet tracks with no remote chunks failed, after which
presign rejects retained final uploads. Neither a valid guest cookie nor an
upload-scoped token can reopen that terminal track. The prototype keeps local
files rather than bypassing authorization.

See [evidence.md](./evidence.md) for the regression demonstration and remaining
acceptance matrix. Resolve recoverable upload ownership/server recovery fencing
in a reviewed follow-on decision before claiming delayed native recovery works.
Do not archive this change or mark device-dependent tasks complete.
