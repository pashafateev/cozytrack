import { isReadableAudio } from "@/lib/audio-check";
import {
  BUILD_STATE_SELECT,
  isBuildOwed,
  markTrackFailed,
} from "@/lib/audio-revision";
import { db } from "@/lib/db";
import { randomUUID } from "node:crypto";
import { logServerUploadDiagnostic } from "@/lib/upload-diagnostics-server";
import type { UploadDiagnosticEvent } from "@/lib/upload-diagnostic-event";
import {
  getObjectBytes,
  listTrackSegmentChunkParts,
  newStitchedKey,
  putObjectBytes,
} from "@/lib/s3";
import {
  adoptSegmentAudio,
  findRecorderAudio,
  SEGMENT_AUDIO_SELECT,
  type SegmentAudioRow,
} from "@/lib/segment-audio";
import { materializeTrack } from "@/lib/track-materialization";

export type RecoveryOutcome =
  | "already_complete"
  | "recovered_from_recording"
  | "recovered_from_chunks"
  | "recovered_partial"
  | "skipped_active"
  | "failed_no_chunks"
  | "failed_too_large"
  | "failed_unreadable"
  | "failed_materialization";

export interface RecoveryResult {
  trackId: string;
  outcome: RecoveryOutcome;
  partial: boolean;
  status: string;
  chunkCount: number;
  missingPartNumbers: number[];
}

export interface RecoverTrackOptions {
  // Skip chunk-stitching when the newest chunk's S3 LastModified is younger
  // than this. Guards against racing in-flight uploads while the client is
  // still actively writing chunks. Pass undefined to disable the gate.
  chunkStitchMinAgeMs?: number;
  // Hard cap on total chunk bytes materialized in memory during stitch.
  // Exceeding this marks the track failed; chunks remain in S3 for manual
  // ffmpeg recovery.
  maxStitchBytes?: number;
}

const DEFAULT_MAX_STITCH_BYTES = 512 * 1024 * 1024;
const CHUNK_READ_CONCURRENCY = 8;

type ChunkPart = {
  partNumber: number;
  key: string;
  size: number;
  lastModified?: Date;
};

type MergedChunkParts =
  | {
      ok: true;
      bytes: Uint8Array;
      missingPartNumbers: number[];
    }
  | {
      ok: false;
      totalSize: number;
    };

async function mergeChunkParts(
  parts: ChunkPart[],
  maxStitchBytes?: number,
): Promise<MergedChunkParts> {
  const totalSize = parts.reduce((sum, part) => sum + part.size, 0);
  const cap = maxStitchBytes ?? DEFAULT_MAX_STITCH_BYTES;
  if (totalSize > cap) {
    return { ok: false, totalSize };
  }

  const missingPartNumbers: number[] = [];
  const maxPart = parts[parts.length - 1].partNumber;
  const present = new Set(parts.map((part) => part.partNumber));
  for (let partNumber = 0; partNumber <= maxPart; partNumber += 1) {
    if (!present.has(partNumber)) missingPartNumbers.push(partNumber);
  }

  const chunkBytes: Uint8Array[] = [];
  for (
    let start = 0;
    start < parts.length;
    start += CHUNK_READ_CONCURRENCY
  ) {
    const batch = await Promise.all(
      parts
        .slice(start, start + CHUNK_READ_CONCURRENCY)
        .map((part) => getObjectBytes(part.key)),
    );
    // Promise.all preserves input order, and batches are appended in part
    // order, so the merged WebM remains deterministic while S3 latency is
    // amortized across a bounded number of requests.
    chunkBytes.push(...batch);
  }

  const totalBytes = chunkBytes.reduce(
    (sum, bytes) => sum + bytes.byteLength,
    0,
  );
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const bytes of chunkBytes) {
    merged.set(bytes, offset);
    offset += bytes.byteLength;
  }

  return {
    ok: true,
    bytes: merged,
    missingPartNumbers,
  };
}

async function currentState(trackId: string) {
  const track = await db.track.findUnique({
    where: { id: trackId },
    select: { status: true, partial: true },
  });
  if (!track) throw new Error(`Track ${trackId} not found`);
  return track;
}

/**
 * Ends a recovery that found nothing usable. If the track changed since it
 * was read (say, its recorder's upload was just published), it is left alone
 * and reported as it now is.
 */
async function failRecovery(
  track: { id: string; audioRevision: number },
  outcome: "failed_too_large" | "failed_unreadable" | "failed_no_chunks",
  chunkCount: number,
): Promise<RecoveryResult> {
  const result = { trackId: track.id, chunkCount, missingPartNumbers: [] };
  if (await markTrackFailed(track.id, track.audioRevision)) {
    return { ...result, outcome, partial: false, status: "failed" };
  }
  const now = await currentState(track.id);
  return {
    ...result,
    outcome: now.status === "complete" ? "already_complete" : "skipped_active",
    ...now,
  };
}

type Stitched = {
  outcome: "stitched";
  // False if the segment got its audio, or was closed, in the meantime.
  adopted: boolean;
  bytes: number;
  missingPartNumbers: number[];
};
type StitchResult = Stitched | { outcome: "too_large" | "unreadable"; bytes: number };

/**
 * Joins a segment's chunk parts into a new file and makes that the segment's
 * audio, unless the recorder's own file got there first. The parts are always
 * kept, for a manual attempt with ffmpeg.
 */
async function stitchSegment(input: {
  sessionId: string;
  trackId: string;
  segment: SegmentAudioRow;
  parts: ChunkPart[];
  maxStitchBytes?: number;
  reopenTrack?: boolean;
}): Promise<StitchResult> {
  const { sessionId, trackId, segment } = input;
  const segmentId = segment.id;
  const merged = await mergeChunkParts(input.parts, input.maxStitchBytes);
  if (!merged.ok) {
    console.warn(
      `[recovery] track=${trackId} segment=${segmentId} chunks total ${merged.totalSize} bytes exceeds cap ${
        input.maxStitchBytes ?? DEFAULT_MAX_STITCH_BYTES
      }; chunks preserved`,
    );
    return { outcome: "too_large", bytes: merged.totalSize };
  }
  const { missingPartNumbers } = merged;
  const bytes = merged.bytes.byteLength;
  if (!(await isReadableAudio(merged.bytes))) {
    // For instance without the first part, which holds the file's header.
    console.warn(
      `[recovery] track=${trackId} segment=${segmentId} chunks cannot be played; missing partNumbers=${missingPartNumbers.join(",")}; chunks preserved`,
    );
    return { outcome: "unreadable", bytes };
  }
  const key = newStitchedKey(
    sessionId,
    trackId,
    segmentId,
    segment.recoveredFromChunks,
  );
  await putObjectBytes(key, merged.bytes);
  const { outcome } = await adoptSegmentAudio({
    sessionId,
    trackId,
    segmentId,
    key,
    origin: "chunks",
    partial: missingPartNumbers.length > 0,
    reopenTrack: input.reopenTrack,
  });
  if (outcome === "adopted" && missingPartNumbers.length > 0) {
    console.warn(
      `[recovery] track=${trackId} segment=${segmentId} stitched with gaps; missing partNumbers=${missingPartNumbers.join(",")}`,
    );
  }
  return {
    outcome: "stitched",
    adopted: outcome === "adopted",
    bytes,
    missingPartNumbers,
  };
}

/** Publishes a track whose newest usable segment was just stitched. */
async function publishStitched(
  trackId: string,
  chunkCount: number,
  stitched: Stitched,
  newerSegmentLost: boolean,
): Promise<RecoveryResult> {
  const { adopted } = stitched;
  const missingPartNumbers = adopted ? stitched.missingPartNumbers : [];
  const partial = missingPartNumbers.length > 0 || newerSegmentLost;
  const materialized = await materializeTrack(trackId, {
    partial,
    skipMissingSegments: true,
    ...(newerSegmentLost ? { allowIncompleteLatest: true } : {}),
  });
  const result = { trackId, partial, status: materialized.status, chunkCount, missingPartNumbers };
  if (materialized.status !== "complete") {
    return { ...result, outcome: "failed_materialization" };
  }
  if (!adopted) return { ...result, outcome: "recovered_from_recording" };
  return { ...result, outcome: partial ? "recovered_partial" : "recovered_from_chunks" };
}

export interface InterruptedTrackSegmentRecoveryResult {
  recoveredSegmentIds: string[];
  partial: boolean;
}

// A later segment completing after the take is authoritatively stopped proves
// that older attempts for the same participant are no longer active. Recover
// the audio of those older attempts before the caller materializes the logical
// track once.
export async function recoverInterruptedTrackSegments(
  trackId: string,
  beforeSegmentIndex: number,
  options: Pick<RecoverTrackOptions, "maxStitchBytes"> = {},
): Promise<InterruptedTrackSegmentRecoveryResult> {
  const track = await db.track.findUnique({
    where: { id: trackId },
    select: { id: true, sessionId: true, partial: true, oldKeyReused: true },
  });
  if (!track) {
    throw new Error(`Track ${trackId} not found`);
  }

  const segments = await db.trackSegment.findMany({
    where: { trackId },
    orderBy: { segmentIndex: "asc" },
    select: { ...SEGMENT_AUDIO_SELECT, status: true, segmentIndex: true },
  });
  const interrupted = segments.filter(
    (segment) =>
      segment.segmentIndex < beforeSegmentIndex &&
      segment.status !== "complete" &&
      segment.status !== "failed",
  );

  const recoveredSegmentIds: string[] = [];
  let partial = track.partial;
  const persistPartial = async () => {
    if (partial) return;
    await db.track.update({
      where: { id: trackId },
      data: { partial: true },
    });
    partial = true;
  };

  const attemptId = randomUUID();
  for (const segment of interrupted) {
    const startedAt = Date.now();
    const log = (
      outcome: UploadDiagnosticEvent["outcome"],
      details: { bytes?: number; recoveryOutcome?: RecoveryOutcome; errorCategory?: "unknown" } = {},
    ) => logServerUploadDiagnostic({
      attemptId, sessionId: track.sessionId, trackId, segmentId: segment.id,
      kind: "retry", stage: "recovery", outcome, partial,
      elapsedMs: Date.now() - startedAt, ...details,
    });
    log("started");
    try {
      // With another completed segment to include, the published audio is
      // stale, so either adoption takes the track out of complete.
      const uploaded = await findRecorderAudio(track, segment);
      if (typeof uploaded !== "string") {
        const { outcome } = await adoptSegmentAudio({
          sessionId: track.sessionId,
          trackId,
          segmentId: segment.id,
          key: uploaded.key,
          origin: "recorder",
          // Only its recorder could upload once the segment was marked.
          mayReplaceChunks: true,
          reopenTrack: true,
        });
        if (outcome === "adopted") recoveredSegmentIds.push(segment.id);
        log(outcome === "adopted" ? "already_exists" : "unknown", {
          recoveryOutcome: "recovered_from_recording",
        });
        continue;
      }

      const parts = await listTrackSegmentChunkParts(
        track.sessionId,
        trackId,
        segment.id,
      );
      if (parts.length === 0) {
        log("unknown", { bytes: 0 });
        continue;
      }
      const stitched = await stitchSegment({
        sessionId: track.sessionId,
        trackId,
        segment,
        parts,
        maxStitchBytes: options.maxStitchBytes,
        reopenTrack: true,
      });
      if (stitched.outcome !== "stitched") {
        await persistPartial();
        log("retained", {
          bytes: stitched.bytes,
          recoveryOutcome:
            stitched.outcome === "too_large" ? "failed_too_large" : "failed_unreadable",
        });
        continue;
      }
      if (!stitched.adopted) {
        log("unknown");
        continue;
      }
      if (stitched.missingPartNumbers.length > 0) partial = true;
      recoveredSegmentIds.push(segment.id);
      log("succeeded", {
        bytes: stitched.bytes,
        recoveryOutcome: "recovered_from_chunks",
      });
    } catch (error) {
      log("failed", { errorCategory: "unknown" });
      throw error;
    }
  }

  return { recoveredSegmentIds, partial };
}

// A participant can finish its replacement segment before the host stops the
// take. Upload completion cannot recover older attempts while the take is
// active, so the authoritative stop transition provides the second trigger.
// Re-running this after a failed stop response is safe: already recovered
// segments are skipped, while failed materialization remains retryable.
export async function recoverStoppedTakeTracks(
  takeId: string,
): Promise<string[]> {
  const tracks = await db.track.findMany({
    where: { takeId },
    select: {
      id: true,
      sessionId: true,
      status: true,
      partial: true,
      ...BUILD_STATE_SELECT,
      segments: {
        orderBy: { segmentIndex: "asc" },
        select: {
          id: true,
          status: true,
          segmentIndex: true,
        },
      },
    },
  });
  const rematerializedTrackIds: string[] = [];
  const attemptId = randomUUID();

  for (const track of tracks) {
    const latestSegment = track.segments[track.segments.length - 1];
    if (!latestSegment || latestSegment.status !== "complete") continue;

    const hasInterruptedOlderSegment = track.segments.some(
      (segment) =>
        segment.segmentIndex < latestSegment.segmentIndex &&
        segment.status !== "complete" &&
        segment.status !== "failed",
    );
    let recovered: InterruptedTrackSegmentRecoveryResult = {
      recoveredSegmentIds: [],
      partial: false,
    };
    if (hasInterruptedOlderSegment) {
      recovered = await recoverInterruptedTrackSegments(
        track.id,
        latestSegment.segmentIndex,
      );
    }

    const shouldMaterialize =
      hasInterruptedOlderSegment ||
      recovered.recoveredSegmentIds.length > 0 ||
      recovered.partial ||
      track.status !== "complete" ||
      isBuildOwed(track);
    if (!shouldMaterialize) continue;

    const startedAt = Date.now();
    const log = (
      outcome: UploadDiagnosticEvent["outcome"],
      details: { materializationStatus?: Awaited<ReturnType<typeof materializeTrack>>["status"]; errorCategory?: "unknown" } = {},
    ) => logServerUploadDiagnostic({
      attemptId, sessionId: track.sessionId, trackId: track.id,
      segmentId: latestSegment.id, kind: "retry", stage: "materialize", outcome,
      partial: track.partial || recovered.partial, elapsedMs: Date.now() - startedAt, ...details,
    });
    log("started");
    let materialized;
    try {
      materialized = await materializeTrack(
        track.id,
        recovered.partial ? { partial: true } : {},
      );
    } catch (error) {
      log("failed", { errorCategory: "unknown" });
      throw error;
    }
    log(materialized.status === "complete" ? "succeeded" : "failed", {
      materializationStatus: materialized.status,
    });
    if (materialized.status !== "complete") {
      // Nothing was recovered and the track was finished: it still has the
      // audio it had, so a build it is owed need not hold up the stop.
      if (track.status === "complete" && !hasInterruptedOlderSegment) continue;
      throw new Error(
        `Stopped take ${takeId} failed to materialize track ${track.id}: ${materialized.status}`,
      );
    }
    rematerializedTrackIds.push(track.id);
  }

  return rematerializedTrackIds;
}

// Recovery preserves chunk objects in S3 even after joining them.
// The byte-concat stitch is a best-effort fallback; keeping the chunks gives
// an operator the option to re-stitch manually with ffmpeg if needed.
export async function recoverTrack(
  trackId: string,
  options: RecoverTrackOptions = {}
): Promise<RecoveryResult> {
  const attemptId = randomUUID();
  const startedAt = Date.now();
  const scope: { sessionId?: string; segmentId?: string } = {};
  const log = (outcome: UploadDiagnosticEvent["outcome"], result?: RecoveryResult) => {
    if (!scope.sessionId) return;
    logServerUploadDiagnostic({
      attemptId, sessionId: scope.sessionId, trackId, segmentId: scope.segmentId,
      kind: "retry", stage: "recovery", outcome, elapsedMs: Date.now() - startedAt,
      ...(result ? {
        recoveryOutcome: result.outcome, partial: result.partial,
        trackStatus: result.status as UploadDiagnosticEvent["trackStatus"],
      } : outcome === "failed" ? { errorCategory: "unknown" as const } : {}),
    });
  };
  try {
    const result = await recoverTrackInternal(trackId, options, (sessionId, segmentId) => {
      const first = !scope.sessionId;
      scope.sessionId = sessionId;
      scope.segmentId = segmentId;
      if (first) log("started");
    });
    log(result.outcome === "already_complete" ? "already_exists" :
      result.outcome === "skipped_active" ? "unknown" :
        result.outcome.startsWith("failed_") ? "failed" : "succeeded", result);
    return result;
  } catch (error) {
    log("failed");
    throw error;
  }
}

async function recoverTrackInternal(
  trackId: string,
  options: RecoverTrackOptions,
  setDiagnosticScope: (sessionId: string, segmentId?: string) => void,
): Promise<RecoveryResult> {
  const track = await db.track.findUnique({
    where: { id: trackId },
    select: {
      id: true,
      sessionId: true,
      status: true,
      partial: true,
      oldKeyReused: true,
      ...BUILD_STATE_SELECT,
    },
  });

  if (!track) {
    throw new Error(`Track ${trackId} not found`);
  }
  setDiagnosticScope(track.sessionId);

  if (track.status === "complete" && isBuildOwed(track)) {
    // Its segments are settled; only the build that should have followed is
    // missing. If this one fails, the track keeps the audio it has.
    const materialized = await materializeTrack(trackId, {
      allowIncompleteLatest: "if-finished",
      skipMissingSegments: true,
    });
    const now = await currentState(trackId);
    return {
      trackId,
      outcome:
        materialized.status === "complete"
          ? "recovered_from_recording"
          : "failed_materialization",
      ...now,
      chunkCount: 0,
      missingPartNumbers: [],
    };
  }

  if (track.status === "complete") {
    return {
      trackId,
      outcome: "already_complete",
      partial: track.partial,
      status: "complete",
      chunkCount: 0,
      missingPartNumbers: [],
    };
  }

  const { sessionId } = track;

  const segments = await db.trackSegment.findMany({
    where: { trackId },
    orderBy: { segmentIndex: "desc" },
    select: { ...SEGMENT_AUDIO_SELECT, status: true, createdAt: true },
  });
  const [newest, ...older] = segments;
  // Every track has a segment: starting creates both, and tracks from before
  // segments existed were given one.
  if (!newest) return await failRecovery(track, "failed_no_chunks", 0);

  /** Completes a segment from its recorder's own upload, if there is one. */
  const completeFromUpload = async (segment: (typeof segments)[number]) => {
    setDiagnosticScope(sessionId, segment.id);
    if (segment.status === "complete") return true;
    const uploaded = await findRecorderAudio(track, segment);
    if (typeof uploaded === "string") return false;
    await adoptSegmentAudio({
      sessionId,
      trackId,
      segmentId: segment.id,
      key: uploaded.key,
      origin: "recorder",
      // Only its recorder could upload once the segment was marked.
      mayReplaceChunks: true,
    });
    return true;
  };
  const publishRecorded = async (newerSegmentLost: boolean): Promise<RecoveryResult> => {
    const partial = track.partial || newerSegmentLost;
    if (partial && !track.partial) {
      await db.track.update({ where: { id: trackId }, data: { partial: true } });
    }
    const materialized = await materializeTrack(trackId, {
      partial,
      skipMissingSegments: true,
      ...(newerSegmentLost ? { allowIncompleteLatest: true } : {}),
    });
    return {
      trackId,
      outcome:
        materialized.status === "complete"
          ? "recovered_from_recording"
          : "failed_materialization",
      partial,
      status: materialized.status,
      chunkCount: 0,
      missingPartNumbers: [],
    };
  };

  if (await completeFromUpload(newest)) return await publishRecorded(false);

  const newestParts = await listTrackSegmentChunkParts(sessionId, trackId, newest.id);
  // The newest attempt has no final artifact. Recovering anything — stitching
  // its chunks or falling back to older audio — must not race a participant
  // who is still recording, so check for recent activity first (segment row
  // age plus chunk upload times).
  const minAgeMs = options.chunkStitchMinAgeMs;
  if (minAgeMs !== undefined && minAgeMs > 0) {
    const lastActivityMs = Math.max(
      newest.createdAt.getTime(),
      ...newestParts.map((part) => part.lastModified?.getTime() ?? 0),
    );
    if (Date.now() - lastActivityMs < minAgeMs) {
      return {
        trackId,
        outcome: "skipped_active",
        partial: track.partial,
        status: track.status,
        chunkCount: newestParts.length,
        missingPartNumbers: [],
      };
    }
  }

  let unreadableChunks = 0;
  /** Null if the chunks are no use, so that older audio is all there is. */
  const recoverFromChunks = async (
    segment: SegmentAudioRow,
    parts: ChunkPart[],
    newerSegmentLost: boolean,
  ): Promise<RecoveryResult | null> => {
    if (parts.length === 0) return null;
    const stitched = await stitchSegment({
      sessionId,
      trackId,
      segment,
      parts,
      maxStitchBytes: options.maxStitchBytes,
    });
    if (stitched.outcome !== "stitched") {
      if (stitched.outcome === "too_large") {
        return await failRecovery(track, "failed_too_large", parts.length);
      }
      unreadableChunks += parts.length;
      return null;
    }
    return await publishStitched(trackId, parts.length, stitched, newerSegmentLost);
  };

  // The tab died after uploading chunks but before the final blob: those
  // chunks are the newest attempt's audio.
  const fromNewest = await recoverFromChunks(newest, newestParts, false);
  if (fromNewest) return fromNewest;

  // The newest attempt left nothing usable. Anything older is flagged partial
  // instead of being passed off as the whole take.
  for (const segment of older) {
    if (await completeFromUpload(segment)) return await publishRecorded(true);
  }
  const first = older.find((segment) => segment.id === trackId);
  if (first) {
    setDiagnosticScope(sessionId, first.id);
    const fromFirst = await recoverFromChunks(
      first,
      await listTrackSegmentChunkParts(sessionId, trackId, first.id),
      true,
    );
    if (fromFirst) return fromFirst;
  }

  return await failRecovery(
    track,
    unreadableChunks > 0 ? "failed_unreadable" : "failed_no_chunks",
    unreadableChunks,
  );
}
