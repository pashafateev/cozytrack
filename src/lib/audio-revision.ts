import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

/** Selects the columns `isBuildOwed` reads. */
export const BUILD_STATE_SELECT = {
  audioRevision: true,
  publishedRevision: true,
  s3PurgedAt: true,
} as const;

/**
 * Whether a track's segments changed after its published audio was built, so
 * a build is still to come, or died before it could publish.
 */
export function isBuildOwed(track: {
  audioRevision: number;
  publishedRevision: number;
  s3PurgedAt: Date | null;
}): boolean {
  return track.publishedRevision < track.audioRevision && !track.s3PurgedAt;
}

/**
 * Makes every build that read the track before now outdated. Call it in the
 * transaction that starts a segment or changes a segment's audio.
 */
export async function raiseAudioRevision(
  tx: Prisma.TransactionClient,
  trackId: string,
): Promise<void> {
  await tx.track.updateMany({
    where: { id: trackId },
    data: { audioRevision: { increment: 1 } },
  });
}

/**
 * Marks an unfinished track failed, unless its audio changed since
 * `audioRevision` was read or it has been published meanwhile.
 */
export async function markTrackFailed(
  trackId: string,
  audioRevision: number,
): Promise<boolean> {
  const updated = await db.track.updateMany({
    where: { id: trackId, status: { not: "complete" }, audioRevision },
    data: { status: "failed" },
  });
  return updated.count > 0;
}
