# Per-Person Listening Volume Implementation Plan

**Goal:** Let each listener set how loud they hear each other participant.

**Architecture:** Settings live in `RoomContent`, keyed by LiveKit identity and
saved per session in localStorage. A small renderer replaces
`RoomAudioRenderer` and passes each remote track its own playback volume.
Nothing in capture, recording or publishing changes.

**Tech Stack:** React, livekit-client 2.18, vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-26-participant-volume-design.md`

## Global Constraints

- Volume 0-100%, default 100%. `webAudioMix` stays off.
- Copy: "Only changes what you hear".
- No edits to recorder, capture or publish code, or to existing tests.

## Review Focus

- Muted person rejoins, or the page reloads: they stay muted.
- Saved settings are corrupt, or storage throws: fall back to 100%, no crash.
- The person leaves while their popup is open: it disappears.
- The browser ignores playback volume (iPhone): no control that does nothing.
- Name near the screen edge: the popup stays on screen.

## Tasks

- [x] **1. Settings and storage** — `src/lib/participant-volume.ts`,
  `src/hooks/useParticipantVolumes.ts`; test `tests/participant-volume.test.ts`.
  `ParticipantVolume = { volume: number; muted: boolean }`, plus
  `loadParticipantVolumes`, `saveParticipantVolumes`, `effectiveVolume`,
  `toggleMuted`, `canSetPlaybackVolume`.
- [x] **2. Playback** — `src/components/ParticipantAudioRenderer.tsx`; test
  `tests/participant-audio-renderer.test.ts`.
- [x] **3. Popup and studio wiring** —
  `src/components/ParticipantVolumeControl.tsx`, `src/app/studio/[id]/page.tsx`,
  icons; tests `tests/participant-volume-control.test.ts`,
  `tests/studio-participant-volume.test.ts`. The shared studio harness gains
  additive `useTracks`/`AudioTrack` stubs.
- [x] **4. Meters** — `src/lib/received-level.ts`,
  `src/hooks/useRemoteAudioLevels.ts`; test `tests/remote-audio-levels.test.ts`.
  Anyone below 100% keeps a true level bar and clip warning.
- [x] **5. Recording proof** — `tests/browser/participant-volume.spec.ts`
  records both people in the real app while the volume moves between 0 and
  100%, then compares decoded levels.
