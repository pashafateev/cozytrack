import type { Prisma } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import {
  BUILD_STATE_SELECT,
  isBuildOwed,
  raiseAudioRevision,
} from "@/lib/audio-revision";
import { db } from "@/lib/db";
import { deleteTrackSegmentChunks } from "@/lib/s3";
import {
  adoptSegmentAudio,
  findRecorderAudio,
  locateSegmentAudio,
  SEGMENT_AUDIO_SELECT,
} from "@/lib/segment-audio";
import { resolvePrincipal, verifyRecordingUploadToken } from "@/lib/auth";
import { materializeTrack } from "@/lib/track-materialization";
import { recoverInterruptedTrackSegments } from "@/lib/recovery";
import { UploadRouteDiagnostics } from "@/lib/upload-diagnostics-server";
import { sanitizeCaptureStats } from "@/lib/capture-stats";
import { measureRecordingFile } from "@/lib/recording-media";
import { mayReplaceRebuiltFile } from "@/lib/late-full-recording";
import { withSessionLock } from "@/lib/session-lock";

// The whole upload is decoded before it is accepted, and joining segments
// takes longer still.
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  const diagnostics = new UploadRouteDiagnostics("complete");
  const response = await complete(req, diagnostics);
  diagnostics.finish(response.status);
  return response;
}

// Every column a completion can write besides status and completedAt. A row
// with all of them empty was completed by recovery, not by a recorder request.
const RECORDER_FIGURES_ALL_EMPTY = {
  durationMs: null,
  captureWallDurationMs: null,
  driftPpm: null,
  driftStdErrPpm: null,
  driftSampleCount: null,
  driftSpanMs: null,
  driftEndpointPpm: null,
  recorderUserAgent: null,
  encodedMediaDurationMs: null,
  encoderFamily: null,
} as const;

const RECORDER_FIGURES_SELECT = {
  durationMs: true,
  captureWallDurationMs: true,
  driftPpm: true,
  driftStdErrPpm: true,
  driftSampleCount: true,
  driftSpanMs: true,
  driftEndpointPpm: true,
  recorderUserAgent: true,
  encodedMediaDurationMs: true,
  encoderFamily: true,
} as const;

/**
 * Recomputes a complete track's duration as the sum of its complete
 * segments, the same rule materialization uses, when every one of them has a
 * duration and the stored total differs. Returns the updated track, or null
 * when nothing changed. Best effort: it never fails the request.
 */
async function refreshTrackDuration(
  trackId: string,
  currentDurationMs: number | null,
  segments: Array<{ status: string; durationMs: number | null }>,
) {
  const complete = segments.filter((segment) => segment.status === "complete");
  if (complete.length === 0) return null;
  if (complete.some((segment) => segment.durationMs === null)) return null;
  const total = complete.reduce((sum, segment) => sum + segment.durationMs!, 0);
  if (total === currentDurationMs) return null;
  try {
    const updated = await db.track.updateMany({
      where: { id: trackId, status: "complete" },
      data: { durationMs: total },
    });
    if (updated.count === 0) return null;
    return await db.track.findUnique({ where: { id: trackId } });
  } catch (error) {
    // A retry of an already-complete track must keep succeeding.
    console.error(`[complete] track=${trackId} could not refresh its duration:`, error);
    return null;
  }
}

type Measured = {
  encodedMediaDurationMs?: number | null;
  encoderFamily?: string | null;
};

/**
 * Concludes a segment for which nothing was uploaded, for example because its
 * recorder never started. Changes nothing if it was settled meanwhile.
 */
async function concludeWithoutAudio(
  sessionId: string,
  trackId: string,
  segmentId: string,
  figures: Prisma.TrackSegmentUpdateManyMutationInput,
): Promise<void> {
  await withSessionLock(sessionId, async (tx) => {
    const concluded = await tx.trackSegment.updateMany({
      where: {
        id: segmentId,
        status: { notIn: ["complete", "failed"] },
        recoveredFromChunks: false,
      },
      data: { ...figures, status: "complete", completedAt: new Date() },
    });
    if (concluded.count > 0) await raiseAudioRevision(tx, trackId);
  });
}

function withoutNulls(values: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(values).filter(
      ([, value]) => value !== null && value !== undefined,
    ),
  );
}

/**
 * Gives an already-complete segment the figures only this request has.
 * Recovery knows neither the duration nor the capture stats, so a row it
 * completed carries none of them, and without this they are lost for good.
 *
 * Which figures apply depends on where the audio came from:
 * - the recorder's own upload: the whole report applies, measured duration
 *   and drift included;
 * - rebuilt from chunks: only what describes the recorder itself. The drift
 *   figures describe the browser's full capture, and the rebuilt file may
 *   have gaps.
 *
 * Both writes are conditional. Each requires every column a completion can
 * write to be empty, and only non-null values are written, so nothing an
 * earlier request saved can be overwritten or blanked — which also makes
 * retries harmless. The first also requires the rebuilt marker to be unset
 * in the same statement, so it cannot land on a segment recovery stitched.
 */
async function fillFigures(
  segmentId: string,
  durationMs: unknown,
  captureStats: ReturnType<typeof sanitizeCaptureStats>,
  measured: Measured,
): Promise<void> {
  const duration = typeof durationMs === "number" ? durationMs : null;
  const attempts = [
    {
      where: { recoveredFromChunks: false },
      data: withoutNulls({ durationMs: duration, ...(captureStats ?? {}), ...measured }),
    },
    {
      where: {},
      data: withoutNulls({
        durationMs: duration,
        captureWallDurationMs: captureStats?.captureWallDurationMs ?? null,
        recorderUserAgent: captureStats?.recorderUserAgent ?? null,
      }),
    },
  ];
  for (const attempt of attempts) {
    if (Object.keys(attempt.data).length === 0) continue;
    try {
      await db.trackSegment.update({
        where: {
          id: segmentId,
          status: "complete",
          ...attempt.where,
          ...RECORDER_FIGURES_ALL_EMPTY,
        },
        data: attempt.data,
      });
      return;
    } catch (error) {
      if ((error as { code?: string })?.code !== "P2025") throw error;
    }
  }
}

// The upload has already succeeded by the time the file is measured, so the
// measurement gets a fixed time budget and never more. Typical cost is two
// small range reads.
const MEDIA_MEASUREMENT_TIMEOUT_MS = 8_000;

/**
 * Measures the encoded media duration from the stored segment file — never
 * from the client. Purely observational: a failure, or running out of its
 * time budget, leaves the fields unset and must not affect the completion.
 */
async function measureMedia(
  segmentId: string,
  measure: (
    signal: AbortSignal,
  ) => Promise<{ encodedMediaDurationMs: number | null; encoderFamily: string | null }>,
): Promise<Measured> {
  const budget = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Raced as well as cancelled: the signal stops cooperative work, the race
    // returns control even if a read ignores it.
    const measured = await Promise.race([
      measure(budget.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error(
            `media measurement exceeded ${MEDIA_MEASUREMENT_TIMEOUT_MS} ms`,
          );
          budget.abort(error);
          reject(error);
        }, MEDIA_MEASUREMENT_TIMEOUT_MS);
      }),
    ]);
    if (
      measured.encodedMediaDurationMs === null &&
      measured.encoderFamily === null
    ) {
      return {};
    }
    return {
      encodedMediaDurationMs: measured.encodedMediaDurationMs,
      encoderFamily: measured.encoderFamily,
    };
  } catch (error) {
    console.error(
      `[complete] segment=${segmentId} media measurement failed:`,
      error,
    );
    return {};
  } finally {
    clearTimeout(timer);
  }
}

async function complete(req: NextRequest, diagnostics: UploadRouteDiagnostics) {
  try {
    const body = await req.json();
    diagnostics.setScope(body);
    const { sessionId, trackId, durationMs } = body;
    const segmentId =
      typeof body?.segmentId === "string" && body.segmentId.length > 0
        ? body.segmentId
        : trackId;

    if (!sessionId || !trackId) {
      return NextResponse.json(
        { error: "sessionId and trackId are required" },
        { status: 400 }
      );
    }

    const principal = await resolvePrincipal(req, sessionId);
    if (principal?.kind === "guest" && principal.sessionId !== sessionId) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
    if (!principal) {
      const token = req.headers.get("x-cozytrack-recording-token") ?? undefined;
      const uploadPrincipal = await verifyRecordingUploadToken(
        token,
        sessionId,
        trackId,
        segmentId,
      );
      if (!uploadPrincipal) {
        return NextResponse.json({ error: "unauthorized" }, { status: 401 });
      }
    }
    diagnostics.start();

    const existingTrack = await db.track.findUnique({
      where: { id: trackId },
    });
    if (!existingTrack) {
      return NextResponse.json({ error: "Track not found" }, { status: 404 });
    }
    if (existingTrack.sessionId !== sessionId) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
    diagnostics.trackStatus = existingTrack.status;

    const existingSegment = await db.trackSegment.findUnique({
      where: { id: segmentId },
      select: {
        trackId: true,
        status: true,
        segmentIndex: true,
        ...SEGMENT_AUDIO_SELECT,
        ...RECORDER_FIGURES_SELECT,
      },
    });
    if (!existingSegment) {
      return NextResponse.json({ error: "Track segment not found" }, { status: 404 });
    }
    if (existingSegment.trackId !== trackId) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
    // An earlier completion of this finished track died before its audio was
    // published. This request finishes that work.
    const bookkeeping = await db.track.findUnique({
      where: { id: trackId },
      select: { oldKeyReused: true, ...BUILD_STATE_SELECT },
    });
    const buildOwed =
      existingTrack.status === "complete" &&
      bookkeeping !== null &&
      isBuildOwed(bookkeeping);
    const alreadyComplete =
      existingSegment.status === "complete" &&
      existingTrack.status === "complete" &&
      !buildOwed;
    if (existingSegment.status === "failed") {
      return NextResponse.json(
        { error: "Track segment is terminal" },
        { status: 409 },
      );
    }

    // Recorder-side measurements (issue #142). Absent on recovery
    // completions, which did not record the segment themselves.
    const captureStats = sanitizeCaptureStats(body?.captureStats);
    const recorderUserAgent = captureStats?.recorderUserAgent ?? null;
    const measure = (key: string) =>
      measureMedia(segmentId, (signal) =>
        measureRecordingFile(key, recorderUserAgent, { signal }),
      );
    const files = { id: trackId, sessionId, oldKeyReused: bookkeeping?.oldKeyReused ?? false };
    const mayReplaceChunks = await mayReplaceRebuiltFile(
      principal,
      req.headers.get("x-cozytrack-recording-token") ?? undefined,
      sessionId,
      existingTrack,
      segmentId,
    );
    const rebuilt = existingSegment.recoveredFromChunks;
    if (rebuilt && !mayReplaceChunks) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
    // The track has yet to change over to this recording, from what recovery
    // stitched or from a track that was published without it.
    let fullRecordingReceived = rebuilt && existingSegment.audioOrigin === "recorder";
    // Whether the segment has audio, and whether that was found to be playable.
    let hasAudio = true;
    let audioIsChecked = existingSegment.audioOrigin === "recorder";

    if (
      existingSegment.audioOrigin === "recorder" ||
      (existingSegment.status === "complete" && !rebuilt)
    ) {
      // A repeated request, or one that recovery was faster than. If the row
      // carries no figures yet, measure the file so that this report is kept
      // whole. (A row that has figures is neither measured nor touched.)
      const untouched = Object.keys(RECORDER_FIGURES_ALL_EMPTY).every(
        (field) => (existingSegment as Record<string, unknown>)[field] == null,
      );
      const audio = await locateSegmentAudio(files, existingSegment);
      hasAudio = typeof audio !== "string";
      const measured =
        untouched && typeof audio !== "string" ? await measure(audio.key) : {};
      await fillFigures(segmentId, durationMs, captureStats, measured);
    } else {
      // What describes the recorder holds whichever file is used.
      if (rebuilt) await fillFigures(segmentId, durationMs, captureStats, {});
      const uploaded = existingTrack.s3PurgedAt
        ? "unusable"
        : await findRecorderAudio(files, existingSegment);
      if (uploaded === "unusable" || (uploaded === "none" && rebuilt)) {
        // The recorder keeps its copy unless this request succeeds. That
        // includes one whose upload was refused (412) because another file was
        // in the way: confirming it would delete the only full copy.
        return NextResponse.json(
          {
            error:
              "The full recording has not been received, or cannot be read. Request a new upload URL and upload it again.",
          },
          { status: 409 },
        );
      }
      if (uploaded === "none") {
        hasAudio = false;
        await concludeWithoutAudio(sessionId, trackId, segmentId, {
          durationMs: durationMs ?? null,
          ...(captureStats ?? {}),
        });
      } else {
        const measured = await measure(uploaded.key);
        const adopted = await adoptSegmentAudio({
          sessionId,
          trackId,
          segmentId,
          key: uploaded.key,
          origin: "recorder",
          mayReplaceChunks,
          figures: {
            durationMs: durationMs ?? null,
            ...(captureStats ?? {}),
            ...measured,
          },
        });
        if (adopted.outcome === "forbidden") {
          return NextResponse.json({ error: "forbidden" }, { status: 403 });
        }
        if (adopted.outcome === "closed") {
          return NextResponse.json(
            { error: "Track segment is terminal" },
            { status: 409 },
          );
        }
        audioIsChecked = true;
        if (adopted.outcome === "adopted") {
          fullRecordingReceived = adopted.late;
        } else {
          // Another request, or recovery, adopted an upload first. It may have
          // died before it published that.
          fullRecordingReceived = rebuilt;
          await fillFigures(segmentId, durationMs, captureStats, measured);
        }
      }
    }

    const segments = await db.trackSegment.findMany({
      where: { trackId },
      orderBy: { segmentIndex: "asc" },
      select: { id: true, status: true, durationMs: true, segmentIndex: true },
    });
    // The logical track is complete only after materialization creates the
    // downstream-facing artifact at the logical track key. Older incomplete
    // segments are superseded attempts and do not block a newer complete
    // segment, but a newer in-flight segment keeps the logical track pending.
    const latestSegment = segments[segments.length - 1];
    const latestSegmentComplete = latestSegment.status === "complete";
    let recoveredPartial = false;
    let recoveredSibling = false;

    if (
      latestSegmentComplete &&
      latestSegment.id === segmentId &&
      existingTrack.takeId
    ) {
      const take = await db.recordingTake.findUnique({
        where: { id: existingTrack.takeId },
        select: { status: true },
      });
      if (take?.status === "stopped") {
        const recovered = await recoverInterruptedTrackSegments(
          trackId,
          existingSegment.segmentIndex,
        );
        recoveredPartial = recovered.partial;
        recoveredSibling = recovered.recoveredSegmentIds.length > 0;
      }
    }

    // A completed logical track is idempotent, unless an interrupted sibling
    // was only recovered just now and is still missing from it.
    if (alreadyComplete && !recoveredSibling && !fullRecordingReceived) {
      diagnostics.outcome = "already_exists";
      // A late completion may just have given a segment its duration. The
      // track's total is otherwise only recomputed by materialization, which
      // this path does not run.
      const refreshed = await refreshTrackDuration(
        trackId,
        existingTrack.durationMs,
        segments,
      );
      return NextResponse.json(refreshed ?? existingTrack);
    }

    let track;
    if (
      buildOwed ||
      (fullRecordingReceived &&
        (existingTrack.status === "complete" || existingTrack.status === "failed"))
    ) {
      // A complete track stays downloadable with the audio it has until the
      // new build replaces it. Materialize it the way recovery did: a newer
      // segment that never delivered any audio must not hold it back. (One
      // still recording would have moved the track out of either status.)
      const materialized = await materializeTrack(trackId, {
        partial: recoveredPartial,
        allowIncompleteLatest: "if-finished",
        skipMissingSegments: true,
      });
      diagnostics.materialized(materialized.status);
      // Every segment of a published track was checked.
      audioIsChecked ||= hasAudio && materialized.status === "complete";
      if (fullRecordingReceived && materialized.status !== "complete") {
        throw new Error(`Late full recording not applied: ${materialized.status}`);
      }
      track = await db.track.findUnique({ where: { id: trackId } });
    } else if (latestSegmentComplete) {
      const materialized = recoveredPartial
        ? await materializeTrack(trackId, { partial: true })
        : await materializeTrack(trackId);
      diagnostics.materialized(materialized.status);
      // Every segment of a published track was checked.
      audioIsChecked ||= hasAudio && materialized.status === "complete";
      if (fullRecordingReceived && materialized.status !== "complete") {
        throw new Error(`Late full recording not applied: ${materialized.status}`);
      }
      track = await db.track.findUnique({ where: { id: trackId } });
    } else {
      // Conditional write: an older segment's completion can read the
      // segment list before a concurrent newest-segment completion commits.
      // It must not demote the track that completion already promoted —
      // that would strand a fully-complete track in uploading.
      await db.track.updateMany({
        where: { id: trackId, status: { not: "complete" } },
        data: { status: "uploading" },
      });
      track = await db.track.findUnique({ where: { id: trackId } });
    }
    diagnostics.trackStatus = track?.status;

    // Chunk files are temporary crash-safety uploads. With the segment's own
    // recording stored and checked they can be discarded; without it they may
    // be all there is.
    if (audioIsChecked) {
      await deleteTrackSegmentChunks(sessionId, trackId, segmentId);
    }

    return NextResponse.json(track);
  } catch (error) {
    console.error("Failed to complete upload:", error);
    return NextResponse.json(
      { error: "Failed to complete upload" },
      { status: 500 }
    );
  }
}
