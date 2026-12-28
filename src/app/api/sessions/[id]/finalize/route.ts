import { NextRequest, NextResponse } from "next/server";
import { BUILD_STATE_SELECT, isBuildOwed } from "@/lib/audio-revision";
import { db } from "@/lib/db";
import { withSessionLock } from "@/lib/session-lock";
import { recoverTrack } from "@/lib/recovery";

// Finalize can recover a long orphaned recording before it marks the session
// ready. Opt into a media-appropriate function window instead of inheriting a
// short platform default that can terminate recovery with a 504.
export const maxDuration = 300;

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    const session = await db.session.findUnique({
      where: { id },
      include: {
        tracks: { orderBy: { createdAt: "asc" } },
      },
    });

    if (!session) {
      return NextResponse.json(
        { error: "Session not found" },
        { status: 404 }
      );
    }

    if (session.status !== "ready") {
      const stuck = (
        await db.track.findMany({
          where: { sessionId: id },
          orderBy: { createdAt: "asc" },
          select: { id: true, status: true, ...BUILD_STATE_SELECT },
        })
      ).filter((t) => t.status !== "complete" || isBuildOwed(t));

      // Layer B (issue #56): before reporting pending tracks back to the
      // client, attempt server-side recovery of orphaned chunks. The 30s
      // gate skips chunk-stitching while other participants may still be
      // uploading; the cheap recording.webm-exists check always runs.
      for (const t of stuck) {
        try {
          await recoverTrack(t.id, { chunkStitchMinAgeMs: 30_000 });
        } catch (err) {
          console.error(`[finalize] recoverTrack failed for ${t.id}:`, err);
        }
      }

      // Decide pending-vs-finalize and flip the status under a per-session
      // advisory lock (issue #151). Re-reading every track inside the lock —
      // not just the previously-stuck subset — means a track a concurrent
      // recording start created is seen here and blocks finalize, instead of
      // being stranded on a session we've just marked `ready`. The lock also
      // serializes against the start guards, so a start can't create a track
      // between our read and our status flip.
      const decision = await withSessionLock(id, async (tx) => {
        // A recording start is two-phase: /recording-state creates the take,
        // then presign creates the first track. Checking only tracks would let
        // finalize slip through the window after the take exists but before any
        // track does — it would mark the session `ready`, then presign 409s and
        // the in-progress recording is stranded. Block on an active take too so
        // that whole start is atomic w.r.t. finalize.
        const activeTake = await tx.recordingTake.findFirst({
          where: { sessionId: id, status: "recording" },
          orderBy: { startedAt: "desc" },
          select: { id: true, startedAt: true },
        });

        const tracks = await tx.track.findMany({
          where: { sessionId: id },
          select: { id: true, participantName: true, status: true },
        });

        const pending = tracks
          .filter((t) => t.status !== "complete" && t.status !== "failed")
          .map((t) => ({
            trackId: t.id,
            participantName: t.participantName,
            status: t.status,
          }));

        if (pending.length > 0) {
          return { kind: "pending" as const, pending };
        }

        if (activeTake) {
          return { kind: "active_take" as const, activeTake };
        }

        await tx.session.updateMany({
          where: { id, status: "recording" },
          data: { status: "ready", finalizedAt: new Date() },
        });
        return { kind: "ready" as const };
      });

      if (decision.kind === "pending") {
        return NextResponse.json({ pending: decision.pending }, { status: 409 });
      }
      if (decision.kind === "active_take") {
        return NextResponse.json(
          {
            error: "An unfinished recording take is still active.",
            activeTake: {
              id: decision.activeTake.id,
              startedAt: decision.activeTake.startedAt.toISOString(),
            },
          },
          { status: 409 },
        );
      }
    }

    const updated = await db.session.findUnique({
      where: { id },
      include: {
        tracks: { orderBy: { createdAt: "asc" } },
      },
    });

    if (!updated) {
      return NextResponse.json(
        { error: "Session not found" },
        { status: 404 }
      );
    }

    return NextResponse.json(updated, { status: 200 });
  } catch (error) {
    console.error("Failed to finalize session:", error);
    return NextResponse.json(
      { error: "Failed to finalize session" },
      { status: 500 }
    );
  }
}
