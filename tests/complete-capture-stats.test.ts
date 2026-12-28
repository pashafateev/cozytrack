import { beforeEach, describe, expect, it, vi } from "vitest";

// Contract: /api/upload/complete persists the recorder's capture stats and the
// server-measured media duration on the completed TrackSegment (issue #142).

type Row = Record<string, unknown>;

const mocks = vi.hoisted(() => ({
  track: null as Row | null,
  segment: null as Row | null,
  measureSegmentRecording: vi.fn(),
  materializeTrack: vi.fn(),
  sourceExists: vi.fn(async () => false),
}));

vi.mock("@/lib/db", () => ({
  db: {
    // withSessionLock runs its callback inside db.$transaction.
    $executeRaw: async () => 0,
    async $transaction(fn: (tx: unknown) => unknown) {
      return fn(this);
    },
    track: {
      findUnique: vi.fn(async () => (mocks.track ? { ...mocks.track } : null)),
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        if (typeof where.status === "string" && mocks.track?.status !== where.status) {
          return { count: 0 };
        }
        mocks.track = { ...mocks.track, ...data };
        return { count: 1 };
      }),
    },
    trackSegment: {
      findUnique: vi.fn(async () => (mocks.segment ? { ...mocks.segment } : null)),
      findMany: vi.fn(async () => (mocks.segment ? [{ ...mocks.segment }] : [])),
      update: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
        // Mirror Prisma: a filter beside the id that no longer matches means
        // "record to update not found".
        const status = where.status as string | { notIn?: string[] } | undefined;
        const mismatch =
          typeof status === "string"
            ? mocks.segment?.status !== status
            : (status?.notIn?.includes(mocks.segment?.status as string) ?? false);
        // Any other filter is an equality on a column (absent reads as null).
        const durationMismatch = Object.entries(where).some(
          ([key, value]) =>
            key !== "id" && key !== "status" && (mocks.segment?.[key] ?? null) !== value,
        );
        if (mismatch || durationMismatch) {
          throw Object.assign(new Error("Record to update not found"), { code: "P2025" });
        }
        mocks.segment = { ...mocks.segment, ...data };
        return { ...mocks.segment };
      }),
    },
    recordingTake: { findUnique: vi.fn(async () => null) },
  },
}));

vi.mock("@/lib/auth", () => ({
  resolvePrincipal: vi.fn(async () => ({ kind: "host" })),
  verifyRecordingUploadToken: vi.fn(async () => null),
}));

vi.mock("@/lib/s3", () => ({
  deleteTrackSegmentChunks: vi.fn(async () => undefined),
  trackSegmentSourceRecordingExists: mocks.sourceExists,
}));

vi.mock("@/lib/track-materialization", () => ({
  materializeTrack: mocks.materializeTrack,
}));

vi.mock("@/lib/recovery", () => ({
  recoverInterruptedTrackSegments: vi.fn(async () => ({ partial: false })),
}));

vi.mock("@/lib/recording-media", () => ({
  measureSegmentRecording: mocks.measureSegmentRecording,
}));

import { NextRequest } from "next/server";
import { POST as completeUpload } from "@/app/api/upload/complete/route";

const SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

const FULL_STATS = {
  captureWallDurationMs: 2480,
  driftPpm: -520,
  driftStdErrPpm: 2,
  driftSampleCount: 900,
  driftSpanMs: 2400,
  driftEndpointPpm: -518,
  recorderUserAgent: SAFARI_UA,
};

function complete(body: Row) {
  return completeUpload(
    new NextRequest("http://localhost/api/upload/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s1", trackId: "t1", segmentId: "t1", ...body }),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  mocks.track = { id: "t1", sessionId: "s1", takeId: null, status: "recording" };
  mocks.segment = {
    id: "t1",
    trackId: "t1",
    segmentIndex: 0,
    status: "recording",
    recoveredFromChunks: false,
  };
  mocks.materializeTrack.mockResolvedValue({ status: "complete" });
  mocks.measureSegmentRecording.mockResolvedValue({
    encodedMediaDurationMs: 4_617_578,
    encoderFamily: "webkit",
    measuredFrom: "logical",
  });
  mocks.sourceExists.mockResolvedValue(false);
});

describe("POST /api/upload/complete capture stats", () => {
  it("persists the recorder's capture stats and the server-measured media on the segment", async () => {
    const res = await complete({
      durationMs: 4_620_050,
      captureStats: {
        captureWallDurationMs: 4_620_000,
        driftPpm: -524.2,
        driftStdErrPpm: 1.3,
        driftSampleCount: 923,
        driftSpanMs: 4_610_000,
        driftEndpointPpm: -521.6,
        recorderUserAgent: SAFARI_UA,
      },
    });

    expect(res.status).toBe(200);
    expect(mocks.segment).toMatchObject({
      status: "complete",
      durationMs: 4_620_050,
      captureWallDurationMs: 4_620_000,
      driftPpm: -524.2,
      driftStdErrPpm: 1.3,
      driftSampleCount: 923,
      driftSpanMs: 4_610_000,
      driftEndpointPpm: -521.6,
      recorderUserAgent: SAFARI_UA,
      encodedMediaDurationMs: 4_617_578,
      encoderFamily: "webkit",
    });
    expect(mocks.measureSegmentRecording).toHaveBeenCalledWith(
      "s1", "t1", "t1", SAFARI_UA, { signal: expect.any(AbortSignal) },
    );
  });

  it("measures the stored file before the segment is published as complete", async () => {
    // Once a segment is complete, materialization may replace the file at its
    // key with the merged track. The measurement must come first.
    let statusWhenMeasured: unknown;
    mocks.measureSegmentRecording.mockImplementation(async () => {
      statusWhenMeasured = mocks.segment?.status;
      return { encodedMediaDurationMs: 2459, encoderFamily: "chrome" };
    });

    await complete({ durationMs: 2500 });

    expect(statusWhenMeasured).toBe("recording");
    expect(mocks.segment).toMatchObject({
      status: "complete",
      encodedMediaDurationMs: 2459,
      encoderFamily: "chrome",
    });
  });

  it("never takes the media duration from the client", async () => {
    await complete({
      durationMs: 1000,
      captureStats: { captureWallDurationMs: 1000, encodedMediaDurationMs: 999_999, encoderFamily: "nope" },
    });

    expect(mocks.segment).toMatchObject({
      encodedMediaDurationMs: 4_617_578,
      encoderFamily: "webkit",
    });
  });

  it("measures the stored file even when the client sent no capture stats", async () => {
    const res = await complete({ durationMs: 2500 });

    expect(res.status).toBe(200);
    expect(mocks.segment).toMatchObject({
      status: "complete",
      durationMs: 2500,
      encodedMediaDurationMs: 4_617_578,
      encoderFamily: "webkit",
    });
    expect(mocks.segment).not.toHaveProperty("driftPpm");
    expect(mocks.measureSegmentRecording).toHaveBeenCalledWith(
      "s1", "t1", "t1", null, { signal: expect.any(AbortSignal) },
    );
  });

  it("stores malformed client figures as null without rejecting the completion", async () => {
    const res = await complete({
      durationMs: 2500,
      captureStats: { captureWallDurationMs: "long", driftPpm: 9e9, driftSampleCount: -1 },
    });

    expect(res.status).toBe(200);
    expect(mocks.segment).toMatchObject({
      status: "complete",
      captureWallDurationMs: null,
      driftPpm: null,
      driftSampleCount: null,
    });
  });

  it("completes the segment when measuring the stored file fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.measureSegmentRecording.mockRejectedValue(new Error("storage unavailable"));

    const res = await complete({ durationMs: 2500 });

    expect(res.status).toBe(200);
    expect(mocks.segment).toMatchObject({ status: "complete", durationMs: 2500 });
    expect(mocks.materializeTrack).toHaveBeenCalledWith("t1");
  });

  it("does not complete a segment that recovery failed while it was being measured", async () => {
    mocks.measureSegmentRecording.mockImplementation(async () => {
      // Recovery marks the segment terminal while storage is being read.
      mocks.segment = { ...mocks.segment, status: "failed" };
      return { encodedMediaDurationMs: 2459, encoderFamily: "chrome" };
    });

    const res = await complete({ durationMs: 2500 });

    expect(res.status).toBe(409);
    expect(mocks.segment).toMatchObject({ status: "failed" });
    expect(mocks.segment).not.toHaveProperty("encodedMediaDurationMs");
    expect(mocks.materializeTrack).not.toHaveBeenCalled();
  });

  it("keeps the full report when recovery completes an intact upload during measurement", async () => {
    mocks.measureSegmentRecording.mockImplementation(async () => {
      // A newer segment's completion recovers this one meanwhile, from the
      // browser's own stored file: complete, not marked as rebuilt, and with
      // no duration or capture stats.
      mocks.segment = { ...mocks.segment, status: "complete", completedAt: new Date(0) };
      return { encodedMediaDurationMs: 2459, encoderFamily: "chrome", measuredFrom: "logical" };
    });

    const res = await complete({ durationMs: 2500, captureStats: FULL_STATS });

    expect(res.status).toBe(200);
    // The file is the browser's upload, so everything measured about it holds.
    expect(mocks.segment).toMatchObject({
      status: "complete",
      completedAt: new Date(0),
      durationMs: 2500,
      captureWallDurationMs: 2480,
      driftPpm: -520,
      driftStdErrPpm: 2,
      encodedMediaDurationMs: 2459,
      encoderFamily: "chrome",
    });
  });

  it("keeps only the recorder's own figures when recovery rebuilds and completes the segment during measurement", async () => {
    mocks.measureSegmentRecording.mockImplementation(async () => {
      mocks.segment = {
        ...mocks.segment,
        status: "complete",
        recoveredFromChunks: true,
        completedAt: new Date(0),
      };
      return { encodedMediaDurationMs: 1900, encoderFamily: "chrome", measuredFrom: "source" };
    });

    const res = await complete({ durationMs: 2500, captureStats: FULL_STATS });

    expect(res.status).toBe(200);
    expect(mocks.segment).toMatchObject({
      durationMs: 2500,
      captureWallDurationMs: 2480,
      recorderUserAgent: SAFARI_UA,
    });
    for (const field of ["driftPpm", "driftStdErrPpm", "encodedMediaDurationMs", "encoderFamily"]) {
      expect(mocks.segment).not.toHaveProperty(field);
    }
  });

  it("does not erase stats a concurrent request saved without a duration", async () => {
    mocks.measureSegmentRecording.mockImplementation(async () => {
      // Another request from the recorder completed the segment meanwhile. It
      // carried capture stats but no duration.
      mocks.segment = {
        ...mocks.segment,
        status: "complete",
        durationMs: null,
        captureWallDurationMs: 2480,
        driftSampleCount: 3,
        recorderUserAgent: SAFARI_UA,
      };
      return { encodedMediaDurationMs: 2459, encoderFamily: "chrome" };
    });

    // This request has a duration but only an empty stats report.
    const res = await complete({ durationMs: 2500, captureStats: {} });

    expect(res.status).toBe(200);
    expect(mocks.segment).toMatchObject({
      durationMs: null,
      captureWallDurationMs: 2480,
      driftSampleCount: 3,
      recorderUserAgent: SAFARI_UA,
    });
  });

  it("does not overwrite a partial report a concurrent request saved", async () => {
    mocks.measureSegmentRecording.mockImplementation(async () => {
      // The first request's report held only the drift figures.
      mocks.segment = {
        ...mocks.segment,
        status: "complete",
        driftPpm: -520,
        driftStdErrPpm: 2,
      };
      return { encodedMediaDurationMs: null, encoderFamily: null };
    });

    const res = await complete({
      durationMs: 2500,
      captureStats: { driftPpm: 77, driftStdErrPpm: 9, captureWallDurationMs: 2480 },
    });

    expect(res.status).toBe(200);
    expect(mocks.segment).toMatchObject({ driftPpm: -520, driftStdErrPpm: 2 });
    expect(mocks.segment).not.toHaveProperty("captureWallDurationMs");
    expect(mocks.segment).not.toHaveProperty("durationMs");
  });

  it("carries on when a concurrent request completed the segment during measurement", async () => {
    mocks.measureSegmentRecording.mockImplementation(async () => {
      mocks.segment = { ...mocks.segment, status: "complete", durationMs: 2400 };
      return { encodedMediaDurationMs: 2459, encoderFamily: "chrome" };
    });

    const res = await complete({ durationMs: 2500 });

    expect(res.status).toBe(200);
    // The first completion's figures stand.
    expect(mocks.segment).toMatchObject({ status: "complete", durationMs: 2400 });
    expect(mocks.materializeTrack).toHaveBeenCalledWith("t1");
  });

  it("completes the segment when storage stalls during measurement", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      let signal: AbortSignal | undefined;
      // A read that never returns: the upload itself succeeded, so the
      // segment must still complete once the measurement budget is spent.
      mocks.measureSegmentRecording.mockImplementation(
        (_s: string, _t: string, _g: string, _ua: string | null, deps: { signal: AbortSignal }) => {
          signal = deps.signal;
          return new Promise(() => {});
        },
      );

      const pending = complete({ durationMs: 2500 });
      await vi.advanceTimersByTimeAsync(60_000);
      const res = await pending;

      expect(res.status).toBe(200);
      expect(mocks.segment).toMatchObject({ status: "complete", durationMs: 2500 });
      expect(mocks.segment).not.toHaveProperty("encodedMediaDurationMs");
      // The stalled work is told to stop, not left running.
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes only the recorder's own figures for a segment recovery is rebuilding from chunks", async () => {
    // Recovery has marked the segment as rebuilt from chunk parts, written
    // its stitched file, and not yet marked the segment complete. This
    // request measures that stitched file and wins the status update.
    mocks.measureSegmentRecording.mockImplementation(async () => {
      mocks.segment = { ...mocks.segment, recoveredFromChunks: true };
      return { encodedMediaDurationMs: 1900, encoderFamily: "chrome", measuredFrom: "source" };
    });

    const res = await complete({ durationMs: 2500, captureStats: FULL_STATS });

    expect(res.status).toBe(200);
    // Complete, with what describes the recorder...
    expect(mocks.segment).toMatchObject({
      status: "complete",
      recoveredFromChunks: true,
      durationMs: 2500,
      captureWallDurationMs: 2480,
      recorderUserAgent: SAFARI_UA,
    });
    // ...and nothing that describes the browser's upload, which is no longer
    // the audio this segment holds.
    for (const field of [
      "encodedMediaDurationMs", "encoderFamily", "driftPpm", "driftStdErrPpm",
      "driftSampleCount", "driftSpanMs", "driftEndpointPpm",
    ]) {
      expect(mocks.segment).not.toHaveProperty(field);
    }
    expect(mocks.materializeTrack).toHaveBeenCalledWith("t1");
  });

  it("returns 409 when recovery fails a chunk-rebuilt segment during the request", async () => {
    mocks.measureSegmentRecording.mockImplementation(async () => {
      mocks.segment = { ...mocks.segment, recoveredFromChunks: true, status: "failed" };
      return { encodedMediaDurationMs: null, encoderFamily: null, measuredFrom: null };
    });

    const res = await complete({ durationMs: 2500, captureStats: FULL_STATS });

    expect(res.status).toBe(409);
    expect(mocks.segment).toMatchObject({ status: "failed" });
  });

  it("keeps valid figures when materialization preserves the same upload at the source key", async () => {
    // A concurrent completion copies this segment's own upload to its
    // preserved source key. The bytes are the same: nothing is stale.
    mocks.sourceExists.mockResolvedValue(true);

    const res = await complete({ durationMs: 2500, captureStats: FULL_STATS });

    expect(res.status).toBe(200);
    expect(mocks.segment).toMatchObject({
      status: "complete",
      driftPpm: -520,
      driftStdErrPpm: 2,
      encodedMediaDurationMs: 4_617_578,
      encoderFamily: "webkit",
    });
    expect(mocks.segment).not.toHaveProperty("measuredFrom");
    // No storage round trip stands between the measurement and completion.
    expect(mocks.sourceExists).not.toHaveBeenCalled();
  });

  it("keeps the full report when recovery completed an intact upload before the request arrived", async () => {
    // Recovery found the browser's stored file and completed the segment from
    // it: complete, not marked as rebuilt, no duration or capture stats. The
    // browser's own completion arrives afterwards, e.g. after a reconnect.
    mocks.segment = { ...mocks.segment, status: "complete", completedAt: new Date(0) };

    const res = await complete({ durationMs: 2500, captureStats: FULL_STATS });

    expect(res.status).toBe(200);
    // This is the report the feature exists for: it must not be thrown away.
    expect(mocks.segment).toMatchObject({
      status: "complete",
      completedAt: new Date(0),
      durationMs: 2500,
      captureWallDurationMs: 2480,
      driftPpm: -520,
      driftStdErrPpm: 2,
      driftSampleCount: 900,
      driftEndpointPpm: -518,
      recorderUserAgent: SAFARI_UA,
      encodedMediaDurationMs: 4_617_578,
      encoderFamily: "webkit",
    });
  });

  it("brings the track's total duration up to date when a late completion supplies a segment's duration", async () => {
    // Recovery completed the segment and the track; neither knows a duration.
    mocks.segment = { ...mocks.segment, status: "complete" };
    mocks.track = { ...mocks.track, status: "complete", durationMs: null };

    const res = await complete({ durationMs: 2500, captureStats: FULL_STATS });

    expect(res.status).toBe(200);
    expect(mocks.segment).toMatchObject({ durationMs: 2500 });
    // Ingest must not report a segment duration the track total leaves out.
    expect(mocks.track).toMatchObject({ status: "complete", durationMs: 2500 });
    expect(((await res.json()) as { durationMs: number }).durationMs).toBe(2500);
    expect(mocks.materializeTrack).not.toHaveBeenCalled();
  });

  it("does not attach the browser's drift figures to a segment recovery rebuilt from chunks", async () => {
    // Recovery built the segment from chunk parts, possibly with gaps. The
    // browser's drift fit describes its own full capture, not that file.
    mocks.segment = { ...mocks.segment, status: "complete", recoveredFromChunks: true };

    await complete({ durationMs: 2500, captureStats: FULL_STATS });

    expect(mocks.segment).toMatchObject({
      durationMs: 2500,
      captureWallDurationMs: 2480,
      recorderUserAgent: SAFARI_UA,
    });
    for (const field of [
      "driftPpm", "driftStdErrPpm", "driftSampleCount", "driftSpanMs", "driftEndpointPpm",
      "encodedMediaDurationMs", "encoderFamily",
    ]) {
      expect(mocks.segment).not.toHaveProperty(field);
    }
    expect(mocks.measureSegmentRecording).not.toHaveBeenCalled();
  });

  it("does not re-measure a segment that was already complete", async () => {
    mocks.segment = { ...mocks.segment, status: "complete", driftPpm: -520 };
    mocks.track = { ...mocks.track, status: "complete" };

    const res = await complete({ durationMs: 1, captureStats: { driftPpm: 77 } });

    expect(res.status).toBe(200);
    expect(mocks.segment).toMatchObject({ driftPpm: -520 });
    expect(mocks.measureSegmentRecording).not.toHaveBeenCalled();
  });
});
