import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";

const ALLOWED_STATUSES = new Set(["recording", "ready"]);

export async function listSessions(req: NextRequest): Promise<NextResponse> {
  const statusFilter = req.nextUrl.searchParams.get("status");

  if (statusFilter !== null && !ALLOWED_STATUSES.has(statusFilter)) {
    return NextResponse.json(
      { error: "Invalid status filter" },
      { status: 400 }
    );
  }

  const sessions = await db.session.findMany({
    where: statusFilter ? { status: statusFilter } : undefined,
    include: {
      tracks: {
        select: {
          id: true,
          participantName: true,
          status: true,
          durationMs: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });

  return NextResponse.json(sessions);
}

/**
 * Whether any of a track's audio was rebuilt by the server from uploaded
 * chunk parts and the recorder's full recording has not replaced it. Such
 * audio may stop early: the server knows which parts arrived, not how many
 * there were. `partial` is the stronger statement that audio is missing.
 */
function isRebuiltFromChunks(
  segments: Array<{ status: string; recoveredFromChunks: boolean }> | undefined,
): boolean {
  return (segments ?? []).some(
    (segment) => segment.status === "complete" && segment.recoveredFromChunks,
  );
}

export async function getSession(id: string): Promise<NextResponse> {
  const session = await db.session.findUnique({
    where: { id },
    include: {
      tracks: {
        orderBy: { createdAt: "asc" },
        include: {
          segments: { select: { status: true, recoveredFromChunks: true } },
        },
      },
    },
  });

  if (!session) {
    return NextResponse.json(
      { error: "Session not found" },
      { status: 404 }
    );
  }

  return NextResponse.json({
    ...session,
    // Segment rows stay internal; browsers only need the one flag.
    tracks: session.tracks.map(({ segments, ...track }) => ({
      ...track,
      rebuiltFromChunks: isRebuiltFromChunks(segments),
    })),
  });
}

// Segment fields exposed to downstream processors. s3Prefix stays internal.
const INGEST_SEGMENT_SELECT = {
  id: true,
  segmentIndex: true,
  status: true,
  // Server time the segment row was created (its first presign) — close to,
  // but not, the instant audio capture began.
  startedAt: true,
  completedAt: true,
  // Browser wall-clock duration reported at completion.
  durationMs: true,
  recoveredFromChunks: true,
  captureWallDurationMs: true,
  encodedMediaDurationMs: true,
  driftPpm: true,
  driftStdErrPpm: true,
  driftSampleCount: true,
  driftSpanMs: true,
  driftEndpointPpm: true,
  recorderUserAgent: true,
  encoderFamily: true,
} as const;

/**
 * Session detail for the ingest API. A superset of getSession: every track
 * row is returned as before, plus `segments` (in order) and `segmentCount`,
 * carrying the capture and drift measurements of issue #142. Kept separate
 * from getSession so recorder user agents never reach guests.
 */
export async function getIngestSession(id: string): Promise<NextResponse> {
  const session = await db.session.findUnique({
    where: { id },
    include: {
      tracks: {
        orderBy: { createdAt: "asc" },
        include: {
          segments: {
            orderBy: { segmentIndex: "asc" },
            select: INGEST_SEGMENT_SELECT,
          },
        },
      },
    },
  });

  if (!session) {
    return NextResponse.json(
      { error: "Session not found" },
      { status: 404 }
    );
  }

  return NextResponse.json({
    ...session,
    tracks: session.tracks.map((track) => ({
      ...track,
      segmentCount: track.segments.length,
      rebuiltFromChunks: isRebuiltFromChunks(track.segments),
    })),
  });
}
