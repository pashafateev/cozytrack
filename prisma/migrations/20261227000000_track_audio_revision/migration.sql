-- Publishing by pointer (issue #232). Existing rows start at 0/0: up to date.
ALTER TABLE "Track" ADD COLUMN "audioRevision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Track" ADD COLUMN "publishedRevision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Track" ADD COLUMN "oldKeyReused" BOOLEAN NOT NULL DEFAULT false;

-- Until now a track with a later completed segment could be joined into
-- recording.webm, the first segment's own upload key. Only this moment can
-- tell those tracks from ones recorded afterwards, which never reuse the key.
UPDATE "Track" SET "oldKeyReused" = true
WHERE EXISTS (
  SELECT 1 FROM "TrackSegment"
  WHERE "TrackSegment"."trackId" = "Track"."id"
    AND "TrackSegment"."id" <> "Track"."id"
    AND "TrackSegment"."status" = 'complete'
);
