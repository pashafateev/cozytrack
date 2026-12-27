# Per-person listening volume

**Status:** approved 2026-12-26.

## Intent

Let each person in the studio set how loud they hear each other person, with a
sleek control that can never change the saved recording.

## Goals

- Click a remote person's name (host chip or guest name dot) to open a small
  slider popup above it. Same behaviour for host and guests.
- Range 0-100%, default 100% (today's level). Double-click resets to 100%.
- The speaker icon mutes/unmutes that person for this listener only.
- A small mark stays by the name whenever they are not at 100%.
- Settings survive reconnects and refreshes, in this browser only.
- The popup always shows "Only changes what you hear" and a headphones hint.
- The person's level meter keeps showing their real level.

## Non-goals

- Going above 100%. Deferred until feedback is addressed.
- Echo cancellation or any change to microphone capture.
- Separate sliders for a two-mic host: guests receive one combined track.

## Constraints

- Recording capture, the recorder and the published track are untouched. The
  control only sets playback volume on received audio.
- LiveKit's `webAudioMix` stays off.
- LiveKit drops a stored volume of 0 when a track is re-attached, so a muted
  person must have 0 re-applied after re-attachment.

- Chrome scales the browser's reported level by playback volume, so people below
  100% are metered from the received track instead.
- iPhone and iPad browsers ignore playback volume, so the control is not shown
  there.

## Approaches

1. **Playback element volume, 0-100% (chosen).** No change to how call audio
   plays, and it cannot make feedback worse than today.
2. **`webAudioMix` gain, 0-200%.** Helps a quiet guest, but louder playback
   raises the risk of feedback and speaker bleed.
3. **Changing the sender's level.** Rejected: affects every listener and sits
   next to the recording path.

## Verification

- Unit tests for storage, playback volume and the popup in both views.
- A browser test records while playback volume moves between 0 and 100% and
  checks that the saved audio level does not change.
- A wider invariant test operates every reachable studio control before and
  during a recording and checks the same thing. It finds the controls itself, so
  new ones are covered, and fails on any control it does not know how to use.
