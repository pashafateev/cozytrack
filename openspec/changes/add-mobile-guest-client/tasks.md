# Tasks

Apply status: **paused at feasibility gates**. Prototype source and automated
protocol checks exist; Android compilation/device checks are blocked by the
missing SDK, and final-only native upload has a demonstrated server recovery
incompatibility. See [evidence.md](./evidence.md) for implemented portions,
commands/results, and the required contract decision. Unchecked tasks retain
their original acceptance criteria; source existence alone does not complete them.

## 1. Mobile workspace and guest protocol boundaries

- [ ] 1.1 Add a separate Android-first React Native mobile workspace and the platform-neutral `SessionApi`, `ConversationTransport`, `LocalRecorder`, `LocalRecordingStore`, and `RecordingCoordinator` contracts; verify the Android development build and mobile TypeScript checks succeed without importing browser-only recording modules.
- [ ] 1.2 Implement the configured-origin guest `SessionApi` with native session-cookie handling; verify invite acceptance, authenticated session-state read, LiveKit token issuance, initial presign, and app-restart session behavior against local services without exposing cookie values to application code.
- [ ] 1.3 Implement guest-only room/control admission and UI; verify a guest receives and validates host recording controls, reports its own recording status, and cannot invoke or see host take start/stop/finalize actions.

## 2. Local-first native recording feasibility

- [ ] 2.1 Prototype the Android recorder's final artifact through the existing presign/upload/complete workflow; verify a captured participant track materializes and downloads correctly without changing the server format contract.
- [ ] 2.2 Implement a file-backed local recording manifest/store that durably records capture, session, take, track, segment, upload, and completion state before remote work; verify unit tests cover atomic ordering, interrupted writes, explicit discard, and verified-upload cleanup.
- [ ] 2.3 Implement native upload/finalization coordination using recording-scoped upload tokens and the existing track/segment routes; verify an injected upload failure retains retryable local audio and never calls completion before the final artifact is accepted.
- [ ] 2.4 Implement startup recovery for unfinished local recordings; verify a force-stop/relaunch test finds the retained recording, preserves its identifiers, and completes or clearly retains it after connectivity returns.

## 3. Room audio, capture ownership, and reconnect

- [ ] 3.1 Implement the mobile LiveKit transport and minimal guest room UI; verify Android guests can join an existing desktop-hosted room, publish/listen to audio, and exchange valid recording controls.
- [ ] 3.2 Establish one native microphone/audio-session ownership path for durable recording and LiveKit publication; verify recording integrity and conversational audio through representative output-route and interruption changes without independent competing microphone captures.
- [x] 3.3 Implement authoritative active-take reconciliation on join, reconnect, and resume; verify an active take creates one associated new guest segment, while a stopped take or stale start message does not restart capture.

## 4. Pilot evidence and expansion gate

- [ ] 4.1 Run and record the Android feasibility matrix: representative take duration, connectivity loss, upload recovery, process death/relaunch, room reconnect, app background/foreground, screen lock, and supported audio-route changes; verify every result is classified as passed, failed, or unsupported.
- [x] 4.2 Add guest-facing pilot status/recovery guidance and operator evidence documentation; verify documentation makes no unproven background, lock-screen, iOS, or production-readiness claim and identifies the required evidence for expansion.
- [ ] 4.3 Run the mobile unit/integration checks, Android device validation, and relevant existing server route/lifecycle tests; verify the desktop host workflow remains unchanged and record exact commands and environment limitations.
