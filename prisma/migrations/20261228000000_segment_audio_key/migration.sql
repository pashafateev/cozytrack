-- Which stored file is a segment's audio, and who made it (issue #232).
ALTER TABLE "TrackSegment" ADD COLUMN "audioKey" TEXT;
ALTER TABLE "TrackSegment" ADD COLUMN "audioOrigin" TEXT;

-- Repeats the previous migration's marking for tracks finished by the old
-- version between that migration and its deploy. That version never set
-- publishedRevision; the one that replaced it no longer writes joined tracks
-- to recording.webm, and does set it.
UPDATE "Track" SET "oldKeyReused" = true
WHERE "status" = 'complete'
  AND "publishedRevision" = 0
  AND "s3Key" = 'sessions/' || "sessionId" || '/tracks/' || "id" || '/recording.webm'
  AND EXISTS (
    SELECT 1 FROM "TrackSegment"
    WHERE "TrackSegment"."trackId" = "Track"."id"
      AND "TrackSegment"."id" <> "Track"."id"
      AND "TrackSegment"."status" = 'complete'
  );
