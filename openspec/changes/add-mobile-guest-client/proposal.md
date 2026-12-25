# Proposal

## Why

Cozytrack currently warns that mobile-browser recording can fail when an app is switched or the screen locks. A native participant client would let a guest join an existing desktop-hosted studio while preserving the product's local-first recording promise, but its media, durability, and authentication assumptions must be proven before production mobile support is committed.

## What Changes

- Add an Android-first native **guest** feasibility pilot for joining an existing Cozytrack session; the desktop browser host remains responsible for session creation, invitations, recording start/stop, and finalization.
- Let an authenticated mobile guest join the existing LiveKit room, receive host recording controls, publish/listen to conversation audio, and create only its own recording track.
- Preserve the current server take, logical-track, segment, presigned-upload, and completion contracts. A reconnecting mobile guest resumes an active host-created take as a new segment rather than creating or controlling a take.
- Require local durable recording before remote completion, including recovery after interrupted connectivity or application restart, before considering the pilot successful.
- Establish platform-neutral boundaries for session API/authentication, conversation transport, local recorder, local recording storage, and upload/recovery coordination so an eventual iOS client can share the product protocol without requiring parity in this pilot.
- Gate expansion beyond feasibility on evidence that native media output is compatible with the current recording artifact contract, the microphone can safely serve local recording and LiveKit, guest authentication works from native, and lifecycle interruption recovery is reliable.

The pilot does not promise background or lock-screen continuity, iOS release readiness, or a replacement for the browser studio. Those claims require measured feasibility evidence.

## Capabilities

### New Capabilities

- `mobile-guest-recording`: A native guest can join an existing hosted studio, follow its recording lifecycle, retain its own local recording durably, and upload/recover its participant audio without gaining host authority.

### Modified Capabilities

None. This repository has no existing OpenSpec capability specifications.

## Impact

- New native application/package and platform-specific microphone, audio-session, durable-file, and lifecycle integration; Android is the first supported target.
- Reuse of the existing server contracts in `src/app/api/livekit-token/route.ts`, `src/app/api/sessions/[id]/recording-state/route.ts`, `src/app/api/upload/presign/route.ts`, and `src/app/api/upload/complete/route.ts`; no host-control API is added for the pilot.
- A native HTTP/auth adapter is needed because current client helpers use relative same-origin fetches and session cookies.
- A native LiveKit/control-message adapter is needed because the current transport and studio depend on browser `MediaStream`, `livekit-client`, and React browser components.
- A native durable backup implementation is needed in place of the browser OPFS/IndexedDB store, while retaining the current backup-before-upload and verified-upload cleanup semantics.
- Focused device, process-restart, connectivity-loss, artifact-compatibility, and audio-device-ownership validation is required before any production/mobile expansion decision.
