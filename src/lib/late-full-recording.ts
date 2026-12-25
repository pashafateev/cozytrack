// A recorder's full recording that arrives after recovery already rebuilt its
// segment from chunk parts (issue #226). The upload sits under its own key;
// these two steps bracket the materialization that switches the track to it.

import type { Prisma } from "@prisma/client";
import { SOURCE_BOUND_FIGURES_CLEARED } from "@/lib/capture-stats";
import { db } from "@/lib/db";
import {
  getObjectBytes,
  putObjectBytes,
  trackSegmentRecordingExists,
  trackSegmentRecordingKey,
  trackSegmentSourceRecordingExists,
  trackSegmentSourceRecordingKey,
} from "@/lib/s3";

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

  const now = new Date();
  await db.trackSegment.update({
    where: { id: segmentId },
    data: {
      ...SOURCE_BOUND_FIGURES_CLEARED,
      ...figures,
      status: "complete",
      completedAt: now,
      fullRecordingReceivedAt: now,
    },
  });
}

/** Clears what no longer holds once the track is built from the full recording. */
export async function finishFullRecording(
  trackId: string,
  segmentId: string,
  options: { segmentAudioMissing: boolean },
) {
  await db.trackSegment.update({
    where: { id: segmentId },
    data: { recoveredFromChunks: false },
  });
  // A gap in this segment is filled. Another segment that was rebuilt, or
  // that never delivered its audio, still leaves the track incomplete.
  if (!options.segmentAudioMissing) {
    await db.track.updateMany({
      where: {
        id: trackId,
        partial: true,
        segments: { every: { status: "complete", recoveredFromChunks: false } },
      },
      data: { partial: false },
    });
  }
  await db.track.updateMany({
    where: { id: trackId, session: { status: "ready" } },
    data: { replacedAfterFinalizeAt: new Date() },
  });
  return await db.track.findUnique({ where: { id: trackId } });
}
