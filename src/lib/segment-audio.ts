// Which stored file is a segment's audio (issue #232). It is written down on
// the segment once the file has been read to its end, and from then on nothing
// has to be worked out from which files happen to exist.

import type { Prisma } from "@prisma/client";
import { isReadableAudio } from "@/lib/audio-check";
import { raiseAudioRevision } from "@/lib/audio-revision";
import { SOURCE_BOUND_FIGURES_CLEARED } from "@/lib/capture-stats";
import { db } from "@/lib/db";
import {
  leavesUploadKeyToRecorder,
  listSegmentUploads,
  listTrackSegmentChunkParts,
  openObject,
  retireInvalidFullRecording,
  trackSegmentFullRecordingKey,
  trackSegmentRecordingExists,
  trackSegmentRecordingKey,
  trackSegmentSourceRecordingExists,
  trackSegmentSourceRecordingKey,
} from "@/lib/s3";
import { withSessionLock } from "@/lib/session-lock";

/** The recorder's own file, or one that recovery stitched from chunk parts. */
export type AudioOrigin = "recorder" | "chunks";

export const SEGMENT_AUDIO_SELECT = {
  id: true,
  audioKey: true,
  audioOrigin: true,
  recoveredFromChunks: true,
  fullRecordingReceivedAt: true,
} as const;

export type SegmentAudioRow = {
  id: string;
  audioKey: string | null;
  audioOrigin: string | null;
  recoveredFromChunks: boolean;
  fullRecordingReceivedAt: Date | null;
};

export type TrackFiles = {
  id: string;
  sessionId: string;
  // recording.webm may be a finished track and not the first segment's upload.
  oldKeyReused: boolean;
};

type CheckedFile = "missing" | { readable: boolean; size: number; etag?: string };

async function checkStoredFile(key: string): Promise<CheckedFile> {
  const file = await openObject(key);
  if (!file) return "missing";
  let received = 0;
  async function* counted() {
    for await (const bytes of file!.body) {
      received += bytes.byteLength;
      yield bytes;
    }
    if (received !== file!.size) {
      throw new Error(`Read ${received} of ${file!.size} bytes of ${key}`);
    }
  }
  return {
    readable: file.size > 0 && (await isReadableAudio(counted())),
    size: file.size,
    etag: file.etag,
  };
}

/**
 * The files kept from before uploads had keys of their own: the copy that
 * joining set aside for the first segment, then the upload key itself.
 */
function oldKeys(track: TrackFiles, segmentId: string) {
  const source = trackSegmentSourceRecordingKey(track.sessionId, track.id, segmentId);
  const uploaded = trackSegmentRecordingKey(track.sessionId, track.id, segmentId);
  const usable = segmentId !== track.id || !track.oldKeyReused;
  return [...new Set([source, ...(usable ? [uploaded] : [])])];
}

/**
 * Looks for the recorder's own upload of a segment, for the first file that
 * can be read. Reads whole files, so never call it under the session lock.
 *
 * - none: nothing was uploaded.
 * - unusable: there are files, but none that can be read or that is certain
 *   to be the recorder's. Its recorder must keep its copy.
 */
export async function findRecorderAudio(
  track: TrackFiles,
  segment: SegmentAudioRow,
): Promise<{ key: string } | "none" | "unusable"> {
  const { sessionId, id: trackId } = track;
  const fullKey = trackSegmentFullRecordingKey(sessionId, trackId, segment.id);
  // Before stitched files had keys of their own, recovery put them there.
  const oldKeysAreRecorders =
    !segment.recoveredFromChunks ||
    (segment.audioKey !== null && leavesUploadKeyToRecorder(segment.audioKey));
  const candidates = [
    ...(await listSegmentUploads(sessionId, trackId, segment.id)),
    fullKey,
    ...(oldKeysAreRecorders ? oldKeys(track, segment.id) : []),
  ];
  // The full recording is made of the same chunks, so one that is to replace
  // them cannot be smaller than those that arrived.
  const minSize = segment.recoveredFromChunks
    ? (await listTrackSegmentChunkParts(sessionId, trackId, segment.id)).reduce(
        (sum, part) => sum + part.size,
        0,
      )
    : 0;

  let found = false;
  for (const key of candidates) {
    const file = await checkStoredFile(key);
    if (file === "missing") continue;
    if (file.readable && file.size >= minSize) return { key };
    found = true;
    console.warn(`[segment-audio] segment=${segment.id} cannot use ${key}`);
    if (key === fullKey) {
      await withSessionLock(sessionId, () =>
        retireInvalidFullRecording(sessionId, trackId, segment.id, file.etag),
      );
    }
  }
  if (found) return "unusable";
  // Nothing of the recorder's; is there a file that is only not certain to be?
  const blocked =
    (await trackSegmentRecordingExists(sessionId, trackId, segment.id)) ||
    (await trackSegmentSourceRecordingExists(sessionId, trackId, segment.id));
  return blocked ? "unusable" : "none";
}

/**
 * Where a completed segment's audio is. For one completed before that was
 * recorded, this is the file builds have used.
 *
 * - none: no audio was stored.
 * - unusable: there is a file, but it may be a finished track instead.
 */
export async function locateSegmentAudio(
  track: TrackFiles,
  segment: SegmentAudioRow,
): Promise<{ key: string; origin: AudioOrigin } | "none" | "unusable"> {
  if (segment.audioKey) {
    return { key: segment.audioKey, origin: segment.audioOrigin as AudioOrigin };
  }
  const { sessionId, id: trackId } = track;
  if (segment.fullRecordingReceivedAt) {
    return {
      key: trackSegmentFullRecordingKey(sessionId, trackId, segment.id),
      origin: "recorder",
    };
  }
  const origin = segment.recoveredFromChunks ? "chunks" : "recorder";
  if (await trackSegmentSourceRecordingExists(sessionId, trackId, segment.id)) {
    return {
      key: trackSegmentSourceRecordingKey(sessionId, trackId, segment.id),
      origin,
    };
  }
  if (await trackSegmentRecordingExists(sessionId, trackId, segment.id)) {
    const key = trackSegmentRecordingKey(sessionId, trackId, segment.id);
    return oldKeys(track, segment.id).includes(key) ? { key, origin } : "unusable";
  }
  return "none";
}

/**
 * The file to build a completed segment from. Checks and records it if that
 * has not happened yet.
 */
export async function resolveSegmentAudio(
  track: TrackFiles,
  segment: SegmentAudioRow,
): Promise<{ key: string; origin: AudioOrigin } | "none" | "unusable"> {
  const audio = await locateSegmentAudio(track, segment);
  if (typeof audio === "string" || segment.audioKey) return audio;
  const file = await checkStoredFile(audio.key);
  if (file === "missing") return "none";
  if (!file.readable) return "unusable";
  // The audio stays the same, so the revision does too. Had another file been
  // adopted meanwhile, this changes nothing and the build is outdated.
  await db.trackSegment.updateMany({
    where: { id: segment.id, audioKey: null },
    data: { audioKey: audio.key, audioOrigin: audio.origin },
  });
  return audio;
}

export type AdoptResult =
  // `late`: the track may have been published with the stitched version, or
  // without this segment.
  | { outcome: "adopted"; late: boolean }
  // The segment already has audio that this file may not replace.
  | { outcome: "kept" }
  // The segment has failed, or the session's files were purged.
  | { outcome: "closed" }
  // Only the segment's own recorder may replace what recovery stitched.
  | { outcome: "forbidden" };

/**
 * Makes a file that has been checked the segment's audio and completes the
 * segment, in one step with the figures that describe that file. A stitched
 * file never replaces anything; the recorder's own replaces a stitched one.
 */
export async function adoptSegmentAudio(input: {
  sessionId: string;
  trackId: string;
  segmentId: string;
  key: string;
  origin: AudioOrigin;
  figures?: Prisma.TrackSegmentUpdateInput;
  mayReplaceChunks?: boolean;
  // The stitched file has a gap.
  partial?: boolean;
  // The published audio lacks this segment. Moving the track out of complete
  // leaves a durable sign of that if the build that has to follow dies.
  reopenTrack?: boolean;
}): Promise<AdoptResult> {
  const { sessionId, trackId, segmentId, origin } = input;
  return await withSessionLock(sessionId, async (tx) => {
    const track = await tx.track.findUniqueOrThrow({
      where: { id: trackId },
      select: { s3PurgedAt: true },
    });
    const segment = await tx.trackSegment.findUniqueOrThrow({
      where: { id: segmentId },
      select: { ...SEGMENT_AUDIO_SELECT, status: true, completedAt: true },
    });
    if (track.s3PurgedAt || segment.status === "failed") return { outcome: "closed" };
    const rebuilt = segment.recoveredFromChunks;
    if (origin === "chunks") {
      if (segment.audioKey || segment.status === "complete") return { outcome: "kept" };
    } else {
      if (segment.audioOrigin === "recorder") return { outcome: "kept" };
      if (rebuilt && !input.mayReplaceChunks) return { outcome: "forbidden" };
    }

    let figures = input.figures ?? {};
    if (rebuilt && origin === "recorder") {
      // Figures measured from the stitched file no longer apply. The others
      // describe the recorder, so a request without one must not blank it.
      figures = {
        ...(segment.fullRecordingReceivedAt ? {} : SOURCE_BOUND_FIGURES_CLEARED),
        ...Object.fromEntries(
          Object.entries(figures).filter(([, value]) => value != null),
        ),
      };
    }
    // An upload link for a finished track leads to this key.
    const late =
      origin === "recorder" &&
      (rebuilt ||
        input.key === trackSegmentFullRecordingKey(sessionId, trackId, segmentId));
    await tx.trackSegment.update({
      where: { id: segmentId },
      data: {
        ...figures,
        ...(origin === "chunks" ? SOURCE_BOUND_FIGURES_CLEARED : {}),
        // The build that publishes the recorder's file clears the marker, and
        // notes that the track changed.
        ...(origin === "chunks" || late ? { recoveredFromChunks: true } : {}),
        audioKey: input.key,
        audioOrigin: origin,
        status: "complete",
        completedAt: rebuilt ? new Date() : (segment.completedAt ?? new Date()),
      },
    });
    if (input.partial) {
      await tx.track.updateMany({ where: { id: trackId }, data: { partial: true } });
    }
    if (input.reopenTrack) {
      await tx.track.updateMany({
        where: { id: trackId, status: "complete" },
        data: { status: "uploading" },
      });
    }
    await raiseAudioRevision(tx, trackId);
    return { outcome: "adopted", late };
  });
}
