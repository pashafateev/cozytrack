-- A recorder's full recording that arrives after recovery rebuilt its segment
-- from chunk parts (issue #226). Both null for existing rows.
ALTER TABLE "TrackSegment" ADD COLUMN "fullRecordingReceivedAt" TIMESTAMP(3);
ALTER TABLE "Track" ADD COLUMN "replacedAfterFinalizeAt" TIMESTAMP(3);
