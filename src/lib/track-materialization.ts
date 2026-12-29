import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpegStaticPath from "ffmpeg-static";
import { isReadableAudio } from "@/lib/audio-check";
import {
  BUILD_STATE_SELECT,
  isBuildOwed,
  markTrackFailed,
} from "@/lib/audio-revision";
import { db } from "@/lib/db";
import {
  deleteObject,
  getObjectBytes,
  newTrackBuildKey,
  putObjectBytes,
} from "@/lib/s3";
import {
  resolveSegmentAudio,
  SEGMENT_AUDIO_SELECT,
  type SegmentAudioRow,
} from "@/lib/segment-audio";
import { withSessionLock } from "@/lib/session-lock";

const execFileAsync = promisify(execFile);

type CompletedSegment = SegmentAudioRow & {
  segmentIndex: number;
  status: string;
  durationMs: number | null;
};

export type MaterializationStatus =
  | "complete"
  | "pending"
  | "failed"
  | "superseded";

export type MaterializationResult = {
  trackId: string;
  status: MaterializationStatus;
  s3Key: string;
  segmentCount: number;
  durationMs: number | null;
};

export type RemuxSegmentsInput = {
  sourceKeys: string[];
  outputKey: string;
};

export type MaterializeTrackDeps = {
  readObjectBytes?: (key: string) => Promise<Uint8Array>;
  writeObjectBytes?: (key: string, bytes: Uint8Array) => Promise<void>;
  remuxSegments?: (input: RemuxSegmentsInput) => Promise<void>;
  partial?: boolean;
  // Build although the newest segment never delivered its audio. A caller that
  // found the track finished passes "if-finished": should its participant have
  // started recording again since, finishing it now would refuse their upload.
  allowIncompleteLatest?: boolean | "if-finished";
  skipMissingSegments?: boolean;
};

function totalDurationMs(segments: CompletedSegment[]): number | null {
  if (segments.some((segment) => segment.durationMs === null)) {
    return null;
  }
  return segments.reduce((total, segment) => total + segment.durationMs!, 0);
}

function concatListLine(filePath: string): string {
  return `file '${filePath.replace(/'/g, "'\\''")}'`;
}

async function remuxWebmSegments(
  input: RemuxSegmentsInput,
  deps: Required<Pick<MaterializeTrackDeps, "readObjectBytes" | "writeObjectBytes">>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "cozytrack-materialize-"));

  try {
    const inputPaths: string[] = [];
    for (const [index, sourceKey] of input.sourceKeys.entries()) {
      const inputPath = join(dir, `${index}.webm`);
      await writeFile(inputPath, await deps.readObjectBytes(sourceKey));
      inputPaths.push(inputPath);
    }

    const listPath = join(dir, "segments.txt");
    const outputPath = join(dir, "recording.webm");
    await writeFile(
      listPath,
      `${inputPaths.map(concatListLine).join("\n")}\n`,
    );

    await execFileAsync(
      process.env.FFMPEG_PATH ?? ffmpegStaticPath ?? "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        listPath,
        "-c",
        "copy",
        outputPath,
      ],
    );

    const output = await readFile(outputPath);
    if (!(await isReadableAudio(output))) {
      throw new Error("the joined track cannot be read");
    }
    await deps.writeObjectBytes(input.outputKey, output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Moves the track to a finished build, with everything that describes it, in
 * one step. Refused, changing nothing, if a segment started or changed since
 * the build read them, or if the session's files were purged.
 */
async function publish(input: {
  sessionId: string;
  trackId: string;
  audioRevision: number;
  s3Key: string;
  durationMs: number | null;
  newlyPartial: boolean;
  // The segments whose audio is the recorder's own file.
  recorderSegmentIds: string[];
  everySegmentUsed: boolean;
}): Promise<boolean> {
  const { sessionId, trackId, audioRevision } = input;
  return await withSessionLock(sessionId, async (tx) => {
    const published = await tx.track.updateMany({
      where: { id: trackId, audioRevision, s3PurgedAt: null },
      data: {
        status: "complete",
        s3Key: input.s3Key,
        durationMs: input.durationMs,
        publishedRevision: audioRevision,
        // Never write false here: that would drop a marker set by recovery.
        ...(input.newlyPartial ? { partial: true } : {}),
      },
    });
    if (published.count === 0) return false;

    if (input.recorderSegmentIds.length === 0) return true;
    // Only now do these segments' full recordings replace the rebuilt audio.
    const replaced = await tx.trackSegment.updateMany({
      where: { id: { in: input.recorderSegmentIds }, recoveredFromChunks: true },
      data: { recoveredFromChunks: false },
    });
    if (replaced.count === 0) return true;
    // A gap in these segments is filled. Another segment that was rebuilt, or
    // that never delivered its audio, still leaves the track incomplete.
    if (input.everySegmentUsed) {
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
    return true;
  });
}

async function discardBuild(key: string): Promise<void> {
  try {
    await deleteObject(key);
  } catch (error) {
    // Nothing refers to it, and purging the session removes it.
    console.error(`[materialize] could not delete unused build ${key}:`, error);
  }
}

// How often to start over when segments keep changing during the build.
const MAX_BUILD_ATTEMPTS = 3;

/**
 * Builds the track's audio from its segments and publishes it.
 *
 * - complete: the track has audio built from its current segments.
 * - pending: the newest segment has not delivered its audio yet.
 * - failed: the segments could not be built. A track that already had audio
 *   keeps it, and stays owed a build.
 * - superseded: the track changed meanwhile and somebody else will finish it.
 */
export async function materializeTrack(
  trackId: string,
  deps: MaterializeTrackDeps = {},
): Promise<MaterializationResult> {
  let latestSegmentId: string | undefined;

  for (let attempt = 1; ; attempt += 1) {
    // Read before the segments, so a change between the two reads outdates
    // this build rather than going unnoticed.
    const track = await db.track.findUnique({
      where: { id: trackId },
      select: {
        id: true,
        sessionId: true,
        s3Key: true,
        status: true,
        durationMs: true,
        oldKeyReused: true,
        ...BUILD_STATE_SELECT,
      },
    });

    if (!track) {
      throw new Error(`Track ${trackId} not found`);
    }

    const segments = await db.trackSegment.findMany({
      where: { trackId },
      orderBy: { segmentIndex: "asc" },
      select: {
        ...SEGMENT_AUDIO_SELECT,
        status: true,
        durationMs: true,
        segmentIndex: true,
      },
    });
    const latestSegment = segments[segments.length - 1];
    const completedSegments = segments.filter(
      (segment) => segment.status === "complete",
    );
    const result = (
      status: MaterializationStatus,
      segmentCount: number,
      durationMs: number | null = null,
      s3Key = track.s3Key,
    ): MaterializationResult => ({
      trackId,
      status,
      s3Key,
      segmentCount,
      durationMs,
    });

    if (attempt > 1) {
      if (track.status === "complete" && !isBuildOwed(track)) {
        return result("complete", completedSegments.length, track.durationMs);
      }
      const startedAgain =
        latestSegment?.id !== latestSegmentId &&
        latestSegment?.status !== "complete";
      if (track.s3PurgedAt || startedAgain || attempt > MAX_BUILD_ATTEMPTS) {
        return result("superseded", completedSegments.length);
      }
    }
    latestSegmentId = latestSegment?.id;

    if (
      !latestSegment ||
      (latestSegment.status !== "complete" && !deps.allowIncompleteLatest)
    ) {
      await db.track.updateMany({
        where: { id: trackId, status: { not: "complete" } },
        data: { status: "uploading" },
      });
      return result("pending", completedSegments.length);
    }

    if (
      latestSegment.status !== "complete" &&
      deps.allowIncompleteLatest === "if-finished" &&
      track.status !== "complete" &&
      track.status !== "failed"
    ) {
      return result("superseded", completedSegments.length);
    }

    const { audioRevision } = track;
    const usedSegments: CompletedSegment[] = [];
    const sourceKeys: string[] = [];
    const recorderSegmentIds: string[] = [];
    let unusable: string | null = null;
    let buildKey: string | null = null;
    // Outside the try: storage that cannot answer says nothing about the audio.
    for (const segment of completedSegments) {
      const audio = await resolveSegmentAudio(track, segment);
      if (audio === "none") continue;
      if (audio === "unusable") {
        unusable = segment.id;
        break;
      }
      usedSegments.push(segment);
      sourceKeys.push(audio.key);
      if (audio.origin === "recorder") recorderSegmentIds.push(segment.id);
    }
    let failed = false;
    try {
      // ffmpeg would leave such a segment out of the track without a word.
      if (unusable) throw new Error(`the audio of segment ${unusable} is unusable`);
      // For example a slot concluded after its recorder never started.
      if (
        sourceKeys.length === 0 ||
        (usedSegments.length < completedSegments.length &&
          !deps.skipMissingSegments)
      ) {
        throw new Error("a completed segment has no stored audio");
      }
      if (sourceKeys.length > 1) {
        buildKey = newTrackBuildKey(track.sessionId, trackId);
        const readObjectBytes = deps.readObjectBytes ?? getObjectBytes;
        const writeObjectBytes = deps.writeObjectBytes ?? putObjectBytes;
        const remuxSegments =
          deps.remuxSegments ??
          ((input: RemuxSegmentsInput) =>
            remuxWebmSegments(input, { readObjectBytes, writeObjectBytes }));
        await remuxSegments({ sourceKeys, outputKey: buildKey });
      }
    } catch (error) {
      console.error(`[materialize] track=${trackId} failed:`, error);
      failed = true;
    }

    if (failed) {
      if (await markTrackFailed(trackId, audioRevision)) {
        return result("failed", completedSegments.length);
      }
      const now = await db.track.findUnique({
        where: { id: trackId },
        select: { status: true, audioRevision: true },
      });
      if (now?.status === "complete" && now.audioRevision === audioRevision) {
        return result("failed", completedSegments.length);
      }
      continue;
    }

    // A lone segment's own file is the track.
    const s3Key = buildKey ?? sourceKeys[0]!;
    const durationMs = totalDurationMs(usedSegments);
    const published = await publish({
      sessionId: track.sessionId,
      trackId,
      audioRevision,
      s3Key,
      durationMs,
      newlyPartial:
        Boolean(deps.partial) || usedSegments.length < completedSegments.length,
      recorderSegmentIds,
      everySegmentUsed: usedSegments.length === segments.length,
    });
    if (published) {
      return result("complete", usedSegments.length, durationMs, s3Key);
    }
    // Refused for certain, so nothing refers to this file. Had `publish`
    // thrown, the outcome could be unknown and the file would have to stay.
    if (buildKey) await discardBuild(buildKey);
  }
}
