import { NextRequest, NextResponse } from "next/server";
import {
  BUILD_STATE_SELECT,
  isBuildOwed,
  raiseAudioRevision,
} from "@/lib/audio-revision";
import { db } from "@/lib/db";
import {
  deleteTrackSegmentChunks,
  trackSegmentFullRecordingKey,
} from "@/lib/s3";
import { resolvePrincipal, verifyRecordingUploadToken } from "@/lib/auth";
import { materializeTrack } from "@/lib/track-materialization";
import { recoverInterruptedTrackSegments } from "@/lib/recovery";
import { UploadRouteDiagnostics } from "@/lib/upload-diagnostics-server";
import { sanitizeCaptureStats } from "@/lib/capture-stats";
import {
  measureRecordingFile,
  measureSegmentRecording,
} from "@/lib/recording-media";
import {
  hasFullRecording,
  mayReplaceRebuiltFile,
  receiveFullRecording,
} from "@/lib/late-full-recording";
import { withSessionLock } from "@/lib/session-lock";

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
 * The full completion did not apply: the segment was completed or failed
 * meanwhile, or recovery is rebuilding it from chunks. Brings it to complete
 * if it still can be, then stores whichever figures still apply. Returns
 * false when the segment has failed.
 */
async function settleAfterLostUpdate(
  sessionId: string,
  trackId: string,
  segmentId: string,
  durationMs: unknown,
  captureStats: ReturnType<typeof sanitizeCaptureStats>,
  measured: Measured,
): Promise<boolean> {
  try {
    // Still open, so recovery marked it as rebuilt: complete it without
    // figures. Recovery's own later status update is conditional and yields.
    await withSessionLock(sessionId, async (tx) => {
      await tx.trackSegment.update({
        where: { id: segmentId, status: { notIn: ["complete", "failed"] } },
        data: { status: "complete", completedAt: new Date() },
      });
      await raiseAudioRevision(tx, trackId);
    });
  } catch (error) {
    if ((error as { code?: string })?.code !== "P2025") throw error;
    const current = await db.trackSegment.findUnique({
      where: { id: segmentId },
      select: { status: true },
    });
    if (current?.status !== "complete") return false;
  }
  await fillFigures(segmentId, durationMs, captureStats, measured);
  return true;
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
 * - not rebuilt from chunks: the stored file is the browser's own upload, so
 *   the whole report applies, measured duration and drift included;
 * - rebuilt from chunks: only what describes the recorder itself. The drift
 *   figures describe the browser's full capture, and the rebuilt file may
 *   have gaps.
 *
 * Both writes are conditional. Each requires every column a completion can
 * write to be empty, and only non-null values are written, so nothing an
 * earlier request saved can be overwritten or blanked — which also makes
 * retries harmless. The first also requires the rebuilt marker to be unset
 * in the same statement, so it cannot land on a segment recovery is
 * replacing.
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
        recoveredFromChunks: true,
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
    const buildState =
      existingTrack.status === "complete"
        ? await db.track.findUnique({
            where: { id: trackId },
            select: BUILD_STATE_SELECT,
          })
        : null;
    const buildOwed = buildState !== null && isBuildOwed(buildState);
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
    const measureStoredSegment = () =>
      measureMedia(segmentId, (signal) =>
        measureSegmentRecording(sessionId, trackId, segmentId, recorderUserAgent, {
          signal,
        }),
      );
    let fullRecordingReceived = false;
    if (existingSegment.recoveredFromChunks) {
      // Recovery rebuilt this segment from chunk parts, so completing it needs
      // the recorder's full recording, uploaded to its own key. A recorder
      // whose upload was refused because the rebuilt file was in the way
      // (412) also gets here; confirming that would let it delete the only
      // full copy.
      if (
        !(await mayReplaceRebuiltFile(
          principal,
          req.headers.get("x-cozytrack-recording-token") ?? undefined,
          sessionId,
          existingTrack,
          segmentId,
        ))
      ) {
        return NextResponse.json({ error: "forbidden" }, { status: 403 });
      }
      await fillFigures(segmentId, durationMs, captureStats, {});
      if (
        existingTrack.s3PurgedAt ||
        !(await hasFullRecording(sessionId, trackId, segmentId))
      ) {
        return NextResponse.json(
          {
            error:
              "The full recording has not been received. Request a new upload URL and upload it again.",
          },
          { status: 409 },
        );
      }
      const measured = await measureMedia(segmentId, (signal) =>
        measureRecordingFile(
          trackSegmentFullRecordingKey(sessionId, trackId, segmentId),
          recorderUserAgent,
          { signal },
        ),
      );
      await receiveFullRecording(sessionId, trackId, segmentId, {
        durationMs: typeof durationMs === "number" ? durationMs : null,
        ...(captureStats ?? {}),
        ...measured,
      });
      fullRecordingReceived = true;
    } else if (existingSegment.status === "complete") {
      // Possibly completed by recovery before this request arrived. If the
      // row carries no figures yet, the stored file is still the browser's
      // upload (a rebuilt one was handled above): measure it, so the late
      // report is kept whole. (A row that already has figures is a retry, and
      // is neither measured nor touched.)
      const untouched = Object.keys(RECORDER_FIGURES_ALL_EMPTY).every(
        (field) =>
          (existingSegment as Record<string, unknown>)[field] === null ||
          (existingSegment as Record<string, unknown>)[field] === undefined,
      );
      const measured = untouched ? await measureStoredSegment() : {};
      await fillFigures(segmentId, durationMs, captureStats, measured);
    } else {
      // Measured before the segment is published as complete, so the figures
      // are stored together with the completion they describe.
      const measured = await measureStoredSegment();
      // The status was read before the storage reads above, so the update is
      // conditional: a segment that recovery failed, or that was completed
      // meanwhile, is not overwritten.
      //
      // It also requires that recovery has not marked the segment as rebuilt
      // from chunks. The measured duration and the browser's drift figures
      // describe the browser's own upload; recovery sets its marker before
      // its stitched file exists, so if that file could have been measured,
      // or is about to replace the upload, this condition fails and those
      // figures are never published against it.
      try {
        await withSessionLock(sessionId, async (tx) => {
          await tx.trackSegment.update({
            where: {
              id: segmentId,
              status: { notIn: ["complete", "failed"] },
              recoveredFromChunks: false,
            },
            data: {
              status: "complete",
              durationMs: durationMs ?? null,
              completedAt: new Date(),
              ...(captureStats ?? {}),
              ...measured,
            },
          });
          await raiseAudioRevision(tx, trackId);
        });
      } catch (error) {
        if ((error as { code?: string })?.code !== "P2025") throw error;
        if (!(await settleAfterLostUpdate(sessionId, trackId, segmentId, durationMs, captureStats, measured))) {
          return NextResponse.json(
            { error: "Track segment is terminal" },
            { status: 409 },
          );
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
    let recoveredStoppedTake = false;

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
        recoveredStoppedTake = true;
      }
    }

    // A completed logical track is normally idempotent, but the latest
    // segment of a stopped take must still retry interrupted sibling recovery.
    // A previous attempt can fail after the replacement segment completed but
    // before invalidating/rematerializing the stale logical artifact.
    if (alreadyComplete && !recoveredStoppedTake && !fullRecordingReceived) {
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
      if (fullRecordingReceived && materialized.status !== "complete") {
        throw new Error(`Late full recording not applied: ${materialized.status}`);
      }
      track = await db.track.findUnique({ where: { id: trackId } });
    } else if (latestSegmentComplete) {
      const materialized = recoveredPartial
        ? await materializeTrack(trackId, { partial: true })
        : await materializeTrack(trackId);
      diagnostics.materialized(materialized.status);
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

    // After segment completion, recording.webm is the authoritative artifact
    // for that segment. Chunk files are temporary crash-safety uploads and can
    // be discarded.
    await deleteTrackSegmentChunks(sessionId, trackId, segmentId);

    return NextResponse.json(track);
  } catch (error) {
    console.error("Failed to complete upload:", error);
    return NextResponse.json(
      { error: "Failed to complete upload" },
      { status: 500 }
    );
  }
}
