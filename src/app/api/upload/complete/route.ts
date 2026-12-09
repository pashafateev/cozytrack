import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import {
  deleteTrackSegmentChunks,
  trackSegmentSourceRecordingExists,
} from "@/lib/s3";
import { resolvePrincipal, verifyRecordingUploadToken } from "@/lib/auth";
import { materializeTrack } from "@/lib/track-materialization";
import { recoverInterruptedTrackSegments } from "@/lib/recovery";
import { UploadRouteDiagnostics } from "@/lib/upload-diagnostics-server";
import { sanitizeCaptureStats } from "@/lib/capture-stats";
import { measureSegmentRecording } from "@/lib/recording-media";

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

/**
 * Gives a segment that recovery completed the figures only the recorder has.
 * Recovery knows neither the duration nor the capture stats, so a row it
 * completed carries none of them, and without this they are lost for good.
 * The filter requires every column a completion can write to be empty, and
 * only non-null values are written, so nothing an earlier recorder request
 * saved can be overwritten or blanked — which also makes retries harmless.
 */
async function fillRecorderFigures(
  segmentId: string,
  durationMs: unknown,
  captureStats: ReturnType<typeof sanitizeCaptureStats>,
): Promise<void> {
  const fill = Object.fromEntries(
    Object.entries({
      durationMs: typeof durationMs === "number" ? durationMs : null,
      ...(captureStats ?? {}),
    }).filter(([, value]) => value !== null && value !== undefined),
  );
  if (Object.keys(fill).length === 0) return;
  try {
    await db.trackSegment.update({
      where: { id: segmentId, status: "complete", ...RECORDER_FIGURES_ALL_EMPTY },
      data: fill,
    });
  } catch (error) {
    if ((error as { code?: string })?.code !== "P2025") throw error;
  }
}

/**
 * The file was measured at the logical key because no preserved source
 * existed then. If one exists now, recovery wrote it in the meantime, and
 * materialization will build the track from that source rather than from the
 * file that was measured. The measurement is then dropped instead of being
 * left to describe the wrong audio. Best effort, like the measurement itself.
 */
async function unbindStaleMeasurement(
  sessionId: string,
  trackId: string,
  segmentId: string,
): Promise<void> {
  try {
    if (!(await trackSegmentSourceRecordingExists(sessionId, trackId, segmentId))) {
      return;
    }
    await db.trackSegment.update({
      where: { id: segmentId },
      data: { encodedMediaDurationMs: null, encoderFamily: null },
    });
  } catch (error) {
    console.error(
      `[complete] segment=${segmentId} could not re-check its measurement:`,
      error,
    );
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
  sessionId: string,
  trackId: string,
  segmentId: string,
  recorderUserAgent: string | null,
): Promise<{
  encodedMediaDurationMs?: number | null;
  encoderFamily?: string | null;
  measuredFrom?: "source" | "logical" | null;
}> {
  const budget = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Raced as well as cancelled: the signal stops cooperative work, the race
    // returns control even if a read ignores it.
    const measured = await Promise.race([
      measureSegmentRecording(sessionId, trackId, segmentId, recorderUserAgent, {
        signal: budget.signal,
      }),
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
    return measured;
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
      select: { trackId: true, status: true, segmentIndex: true },
    });
    if (!existingSegment) {
      return NextResponse.json({ error: "Track segment not found" }, { status: 404 });
    }
    if (existingSegment.trackId !== trackId) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
    const alreadyComplete =
      existingSegment.status === "complete" &&
      existingTrack.status === "complete";
    if (existingSegment.status === "failed") {
      return NextResponse.json(
        { error: "Track segment is terminal" },
        { status: 409 },
      );
    }

    // Recorder-side measurements (issue #142). Absent on recovery
    // completions, which did not record the segment themselves.
    const captureStats = sanitizeCaptureStats(body?.captureStats);
    if (existingSegment.status === "complete") {
      // Possibly completed by recovery before this request arrived.
      await fillRecorderFigures(segmentId, durationMs, captureStats);
    } else {
      // Measured before the segment is published as complete: from then on a
      // concurrent completion may materialize the logical track over the
      // default segment's key.
      const { measuredFrom, ...measured } = await measureMedia(
        sessionId,
        trackId,
        segmentId,
        captureStats?.recorderUserAgent ?? null,
      );
      // The status was read before the storage reads above. Complete the
      // segment only if it is still eligible, so a segment that recovery
      // failed, or a concurrent request completed, in the meantime is not
      // overwritten.
      let completedHere = false;
      try {
        await db.trackSegment.update({
          where: { id: segmentId, status: { notIn: ["complete", "failed"] } },
          data: {
            status: "complete",
            durationMs: durationMs ?? null,
            completedAt: new Date(),
            ...(captureStats ?? {}),
            ...measured,
          },
        });
        completedHere = true;
      } catch (error) {
        if ((error as { code?: string })?.code !== "P2025") throw error;
        const current = await db.trackSegment.findUnique({
          where: { id: segmentId },
          select: { status: true },
        });
        if (current?.status !== "complete") {
          return NextResponse.json(
            { error: "Track segment is terminal" },
            { status: 409 },
          );
        }
        // Completed concurrently, possibly by recovery. The server-measured
        // fields are deliberately not offered here: the file was measured
        // before recovery ran, and recovery may have rebuilt it from chunk
        // parts, so that measurement may describe a different file.
        await fillRecorderFigures(segmentId, durationMs, captureStats);
      }
      if (completedHere && measuredFrom === "logical") {
        await unbindStaleMeasurement(sessionId, trackId, segmentId);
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
    if (alreadyComplete && !recoveredStoppedTake) {
      diagnostics.outcome = "already_exists";
      return NextResponse.json(existingTrack);
    }

    let track;
    if (latestSegmentComplete) {
      if (recoveredPartial) {
        const materialized = await materializeTrack(trackId, { partial: true });
        diagnostics.materialized(materialized.status);
      } else {
        const materialized = await materializeTrack(trackId);
        diagnostics.materialized(materialized.status);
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
