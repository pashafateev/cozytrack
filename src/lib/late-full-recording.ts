// A recorder's full recording that arrives after recovery already rebuilt its
// segment from chunk parts (issue #226). The upload sits under its own key;
// these two steps bracket the materialization that switches the track to it.

import type { Prisma } from "@prisma/client";
import { SOURCE_BOUND_FIGURES_CLEARED } from "@/lib/capture-stats";
import {
  type Principal,
  principalParticipantId,
  verifyRecordingUploadToken,
} from "@/lib/auth";
import { db } from "@/lib/db";
import {
  retireInvalidFullRecording,
  getObjectBytes,
  putObjectBytes,
  trackSegmentFullRecordingState,
  trackSegmentRecordingExists,
  trackSegmentRecordingKey,
  trackSegmentSourceRecordingExists,
  trackSegmentSourceRecordingKey,
} from "@/lib/s3";
import { withSessionLock } from "@/lib/session-lock";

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

/**
 * Whether there is a full recording to use. Set an invalid one aside since its
 * create-only key would otherwise refuse every later upload. The lock and the
 * second look keep two requests from removing a good upload that followed.
 */
export async function hasFullRecording(
  sessionId: string,
  trackId: string,
  segmentId: string,
): Promise<boolean> {
  const state = () =>
    trackSegmentFullRecordingState(sessionId, trackId, segmentId);
  const first = await state();
  if (first !== "invalid") return first === "stored";
  return await withSessionLock(sessionId, async (tx) => {
    const current = await state();
    if (current === "invalid") {
      const segment = await tx.trackSegment.findUniqueOrThrow({
        where: { id: segmentId },
        select: { recoveredFromChunks: true, fullRecordingReceivedAt: true },
      });
      if (segment.recoveredFromChunks && !segment.fullRecordingReceivedAt) {
        await retireInvalidFullRecording(sessionId, trackId, segmentId);
      }
    }
    return current === "stored";
  });
}

/**
 * Makes the full recording the segment's audio from the next materialization
 * on, with the figures that describe it. The segment keeps its rebuilt marker
 * until `finishFullRecording`, so a failure in between leaves the track
 * honestly labelled and the upload retryable.
 */
export async function receiveFullRecording(
  sessionId: string,
  trackId: string,
  segmentId: string,
  figures: Prisma.TrackSegmentUpdateInput,
): Promise<void> {
  // The default segment's rebuilt file is at the logical track key, which
  // materialization is about to overwrite. Keep a copy.
  if (
    segmentId === trackId &&
    !(await trackSegmentSourceRecordingExists(sessionId, trackId, segmentId)) &&
    (await trackSegmentRecordingExists(sessionId, trackId, segmentId))
  ) {
    await putObjectBytes(
      trackSegmentSourceRecordingKey(sessionId, trackId, segmentId),
      await getObjectBytes(
        trackSegmentRecordingKey(sessionId, trackId, segmentId),
      ),
    );
  }

  // Figures measured from the rebuilt file no longer apply. On a retry the
  // stored ones already describe the full recording, which cannot have changed.
  // Either way, a request that leaves a figure out must not blank it.
  const { fullRecordingReceivedAt } = await db.trackSegment.findUniqueOrThrow({
    where: { id: segmentId },
    select: { fullRecordingReceivedAt: true },
  });
  const reported = Object.fromEntries(
    Object.entries(figures).filter(([, value]) => value != null),
  );
  const now = new Date();
  await db.trackSegment.update({
    where: { id: segmentId },
    data: {
      ...(fullRecordingReceivedAt ? {} : SOURCE_BOUND_FIGURES_CLEARED),
      ...reported,
      status: "complete",
      completedAt: now,
      fullRecordingReceivedAt: now,
    },
  });
}

/**
 * Clears what no longer holds once the track is built from the full recording.
 * All or nothing, so a failure leaves the upload retryable. The session lock
 * keeps two segments finishing at once from each still seeing the other as
 * rebuilt, and orders this against finalize.
 */
export async function finishFullRecording(
  sessionId: string,
  trackId: string,
  segmentId: string,
  options: { segmentAudioMissing: boolean },
) {
  return await withSessionLock(sessionId, async (tx) => {
    await tx.trackSegment.update({
      where: { id: segmentId },
      data: { recoveredFromChunks: false },
    });
    // A gap in this segment is filled. Another segment that was rebuilt, or
    // that never delivered its audio, still leaves the track incomplete.
    if (!options.segmentAudioMissing) {
      await tx.track.updateMany({
        where: {
          id: trackId,
          partial: true,
          segments: { every: { status: "complete", recoveredFromChunks: false } },
        },
        data: { partial: false },
      });
    }
    await tx.track.updateMany({
      where: { id: trackId, session: { status: "ready" } },
      data: { replacedAfterFinalizeAt: new Date() },
    });
    return await tx.track.findUnique({ where: { id: trackId } });
  });
}
