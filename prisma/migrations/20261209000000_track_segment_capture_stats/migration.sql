-- Per-segment capture and drift measurements (issue #142). All nullable:
-- existing rows and recovery-completed segments simply have no measurement.
ALTER TABLE "TrackSegment"
ADD COLUMN "recoveredFromChunks" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "captureWallDurationMs" INTEGER,
ADD COLUMN "encodedMediaDurationMs" INTEGER,
ADD COLUMN "driftPpm" DOUBLE PRECISION,
ADD COLUMN "driftStdErrPpm" DOUBLE PRECISION,
ADD COLUMN "driftSampleCount" INTEGER,
ADD COLUMN "driftSpanMs" INTEGER,
ADD COLUMN "driftEndpointPpm" DOUBLE PRECISION,
ADD COLUMN "recorderUserAgent" TEXT,
ADD COLUMN "encoderFamily" TEXT;
