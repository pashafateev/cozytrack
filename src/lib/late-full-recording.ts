// Who may replace audio that recovery rebuilt from chunk parts with a full
// recording that arrives afterwards (issue #226).

import {
  type Principal,
  principalParticipantId,
  verifyRecordingUploadToken,
} from "@/lib/auth";

/**
 * Being in the session is enough to upload into a track that is still open,
 * but not to replace the audio of a finished one: a guest must own the track,
 * or hold the token issued for this recording (their participant id changes if
 * they rejoin with a new cookie). `principal` is null when the caller already
 * authenticated with that token.
 */
export async function mayReplaceRebuiltFile(
  principal: Principal | null,
  recordingToken: string | undefined,
  sessionId: string,
  track: { id: string; participantId: string | null },
  segmentId: string,
): Promise<boolean> {
  if (principal?.kind !== "guest") return true;
  if (track.participantId === principalParticipantId(principal)) return true;
  return (
    (await verifyRecordingUploadToken(
      recordingToken,
      sessionId,
      track.id,
      segmentId,
    )) !== null
  );
}
