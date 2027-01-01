import { describe, it, expect, beforeEach, vi } from "vitest";

const materializationMocks = vi.hoisted(() => ({
  materializeTrack: vi.fn(),
}));

type Track = {
  id: string;
  sessionId: string;
  takeId?: string | null;
  s3Key: string;
  status: string;
  durationMs: number | null;
  partial: boolean;
  audioRevision?: number;
};

type TrackSegment = {
  id: string;
  trackId: string;
  segmentIndex: number;
  status: string;
  durationMs: number | null;
  completedAt?: Date | null;
  createdAt: Date;
};

const trackStore = new Map<string, Track>();
const segmentStore = new Map<string, TrackSegment>();
const s3Objects = new Map<string, Uint8Array>();
const s3Timestamps = new Map<string, Date>();
const putCalls: { key: string; bytes: Uint8Array }[] = [];

function putS3(key: string, bytes: Uint8Array, lastModified?: Date) {
  s3Objects.set(key, bytes);
  s3Timestamps.set(key, lastModified ?? new Date(0));
}

// Whether a file can be played has its own tests; here every file can, unless
// a test says otherwise.
const isReadableAudio = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/lib/audio-check", () => ({ isReadableAudio }));

vi.mock("@/lib/db", () => ({
  db: {
    // withSessionLock runs its callback inside db.$transaction.
    $executeRaw: async () => 0,
    async $transaction(fn: (tx: unknown) => unknown) {
      return fn(this);
    },
    track: {
      findMany: vi.fn(
        async ({ where: { takeId } }: { where: { takeId: string } }) =>
          Array.from(trackStore.values())
            .filter((track) => track.takeId === takeId)
            .map((track) => ({
              id: track.id,
              status: track.status,
              segments: Array.from(segmentStore.values())
                .filter((segment) => segment.trackId === track.id)
                .sort((a, b) => a.segmentIndex - b.segmentIndex)
                .map((segment) => structuredClone(segment)),
            })),
      ),
      findUnique: vi.fn(
        async ({
          where: { id },
          select,
        }: {
          where: { id: string };
          select?: Record<string, boolean>;
        }) => {
          const t = trackStore.get(id);
          if (!t) return null;
          if (!select) return structuredClone(t);
          const out: Record<string, unknown> = {};
          for (const k of Object.keys(select)) {
            out[k] = (t as unknown as Record<string, unknown>)[k];
          }
          return out;
        }
      ),
      findUniqueOrThrow: vi.fn(async ({ where: { id } }: { where: { id: string } }) =>
        structuredClone(trackStore.get(id)!),
      ),
      update: vi.fn(
        async ({
          where: { id },
          data,
        }: {
          where: { id: string };
          data: Partial<Track>;
        }) => {
          const existing = trackStore.get(id);
          if (!existing) throw new Error("not found");
          const updated = { ...existing, ...data };
          trackStore.set(id, updated);
          return structuredClone(updated);
        }
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: {
            id: string;
            status?: string | { not?: string };
            audioRevision?: number;
          };
          data: Partial<Track>;
        }) => {
          const existing = trackStore.get(where.id);
          if (!existing) return { count: 0 };
          if (
            typeof where.status === "string" &&
            existing.status !== where.status
          ) {
            return { count: 0 };
          }
          if (
            typeof where.status === "object" &&
            where.status.not !== undefined &&
            existing.status === where.status.not
          ) {
            return { count: 0 };
          }
          if (
            "audioRevision" in where &&
            existing.audioRevision !== where.audioRevision
          ) {
            return { count: 0 };
          }
          const raised = data.audioRevision as unknown as
            | { increment: number }
            | undefined;
          trackStore.set(where.id, {
            ...existing,
            ...data,
            audioRevision:
              (existing.audioRevision ?? 0) + (raised?.increment ?? 0),
          });
          return { count: 1 };
        },
      ),
    },
    trackSegment: {
      findUniqueOrThrow: vi.fn(async ({ where: { id } }: { where: { id: string } }) =>
        structuredClone(segmentStore.get(id)!),
      ),
      update: vi.fn(
        async ({
          where: { id },
          data,
        }: {
          where: { id: string };
          data: Partial<TrackSegment>;
        }) => {
          const updated = { ...segmentStore.get(id)!, ...data };
          segmentStore.set(id, updated);
          return structuredClone(updated);
        },
      ),
      findMany: vi.fn(
        async ({
          where: { trackId },
          orderBy,
        }: {
          where: { trackId: string };
          orderBy?: { segmentIndex: "asc" | "desc" };
        }) => {
          const list = Array.from(segmentStore.values())
            .filter((segment) => segment.trackId === trackId)
            .sort((a, b) => a.segmentIndex - b.segmentIndex)
            .map((segment) => structuredClone(segment));
          if (orderBy?.segmentIndex === "desc") list.reverse();
          return list;
        }
      ),
      updateMany: vi.fn(
        async ({
          where: { id },
          data,
        }: {
          where: { id: string | { in: string[] } };
          data: Partial<TrackSegment>;
        }) => {
          // Publishing the recorder's files: nothing here was rebuilt before.
          if (typeof id !== "string") return { count: 0 };
          const existing = segmentStore.get(id);
          if (!existing) return { count: 0 };
          segmentStore.set(id, { ...existing, ...data });
          return { count: 1 };
        }
      ),
    },
  },
}));

vi.mock("@/lib/s3", () => ({
  openObject: async (key: string) => {
    const bytes = s3Objects.get(key);
    return bytes ? { size: bytes.byteLength, body: [bytes] } : null;
  },
  listSegmentUploads: async () => [],
  leavesUploadKeyToRecorder: (key: string) => key.includes("/stitched/"),
  newStitchedKey: (sessionId: string, trackId: string, segmentId: string) =>
    `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/stitched/new.webm`,
  trackSegmentFullRecordingKey: (sessionId: string, trackId: string, segmentId: string) =>
    `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/full-recording.webm`,
  trackRecordingKey: (sessionId: string, trackId: string) =>
    `sessions/${sessionId}/tracks/${trackId}/recording.webm`,
  trackPartKey: (sessionId: string, trackId: string, partNumber: number) =>
    `sessions/${sessionId}/tracks/${trackId}/${partNumber}.webm`,
  trackRecordingExists: vi.fn(async (sessionId: string, trackId: string) =>
    s3Objects.has(
      `sessions/${sessionId}/tracks/${trackId}/recording.webm`
    )
  ),
  trackSegmentRecordingKey: (
    sessionId: string,
    trackId: string,
    segmentId: string
  ) =>
    segmentId === trackId
      ? `sessions/${sessionId}/tracks/${trackId}/recording.webm`
      : `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/recording.webm`,
  trackSegmentRecordingExists: vi.fn(
    async (sessionId: string, trackId: string, segmentId: string) =>
      s3Objects.has(
        segmentId === trackId
          ? `sessions/${sessionId}/tracks/${trackId}/recording.webm`
          : `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/recording.webm`
      )
  ),
  trackSegmentSourceRecordingKey: (
    sessionId: string,
    trackId: string,
    segmentId: string
  ) =>
    segmentId === trackId
      ? `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/recording.webm`
      : `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/recording.webm`,
  trackSegmentSourceRecordingExists: vi.fn(
    async (sessionId: string, trackId: string, segmentId: string) =>
      s3Objects.has(
        `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/recording.webm`
      )
  ),
  listTrackSegmentChunkParts: vi.fn(
    async (sessionId: string, trackId: string, segmentId: string) => {
      const prefix =
        segmentId === trackId
          ? `sessions/${sessionId}/tracks/${trackId}/`
          : `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/`;
      const pattern = /^(\d+)\.webm$/;
      const parts: {
        partNumber: number;
        key: string;
        size: number;
        lastModified?: Date;
      }[] = [];
      for (const key of s3Objects.keys()) {
        if (!key.startsWith(prefix)) continue;
        const m = pattern.exec(key.slice(prefix.length));
        if (!m) continue;
        const partNumber = Number(m[1]);
        if (partNumber === 9999) continue;
        parts.push({
          partNumber,
          key,
          size: s3Objects.get(key)?.byteLength ?? 0,
          lastModified: s3Timestamps.get(key),
        });
      }
      parts.sort((a, b) => a.partNumber - b.partNumber);
      return parts;
    }
  ),
  listTrackChunkParts: vi.fn(async (sessionId: string, trackId: string) => {
    const prefix = `sessions/${sessionId}/tracks/${trackId}/`;
    const pattern = /^(\d+)\.webm$/;
    const parts: {
      partNumber: number;
      key: string;
      size: number;
      lastModified?: Date;
    }[] = [];
    for (const key of s3Objects.keys()) {
      if (!key.startsWith(prefix)) continue;
      const m = pattern.exec(key.slice(prefix.length));
      if (!m) continue;
      const partNumber = Number(m[1]);
      if (partNumber === 9999) continue;
      parts.push({
        partNumber,
        key,
        size: s3Objects.get(key)?.byteLength ?? 0,
        lastModified: s3Timestamps.get(key),
      });
    }
    parts.sort((a, b) => a.partNumber - b.partNumber);
    return parts;
  }),
  getObjectBytes: vi.fn(async (key: string) => {
    const bytes = s3Objects.get(key);
    if (!bytes) throw new Error(`missing object ${key}`);
    return bytes;
  }),
  newTrackBuildKey: (sessionId: string, trackId: string) =>
    `sessions/${sessionId}/tracks/${trackId}/builds/new.webm`,
  deleteObject: vi.fn(async () => undefined),
  putObjectBytes: vi.fn(async (key: string, bytes: Uint8Array) => {
    s3Objects.set(key, bytes);
    s3Timestamps.set(key, new Date());
    putCalls.push({ key, bytes });
  }),
}));

vi.mock("@/lib/track-materialization", () => ({
  materializeTrack: materializationMocks.materializeTrack,
}));

import {
  recoverInterruptedTrackSegments,
  recoverStoppedTakeTracks,
  recoverTrack,
} from "@/lib/recovery";
import {
  listTrackSegmentChunkParts,
  putObjectBytes,
} from "@/lib/s3";

beforeEach(() => {
  trackStore.clear();
  segmentStore.clear();
  s3Objects.clear();
  s3Timestamps.clear();
  putCalls.length = 0;
  vi.clearAllMocks();
  materializationMocks.materializeTrack.mockImplementation(
    async (
      trackId: string,
      options?: {
        partial?: boolean;
        allowIncompleteLatest?: boolean;
        skipMissingSegments?: boolean;
      },
    ) => {
      const track = trackStore.get(trackId);
      if (!track) throw new Error("track not found");
      const segments = Array.from(segmentStore.values())
        .filter((segment) => segment.trackId === trackId)
        .sort((a, b) => a.segmentIndex - b.segmentIndex);
      const completed = segments.filter((segment) => segment.status === "complete");
      const durationMs = completed.some((segment) => segment.durationMs === null)
        ? null
        : completed.reduce((sum, segment) => sum + segment.durationMs!, 0);
      const s3Key = `sessions/${track.sessionId}/tracks/${trackId}/recording.webm`;
      trackStore.set(trackId, {
        ...track,
        status: "complete",
        s3Key,
        partial: track.partial || options?.partial || false,
      });
      return {
        trackId,
        status: "complete",
        s3Key,
        segmentCount: completed.length,
        durationMs,
      };
    },
  );
});

function seedTrack(overrides: Partial<Track> = {}): Track {
  const t: Track = {
    id: "t1",
    sessionId: "s1",
    s3Key: "sessions/s1/tracks/t1/recording.webm",
    status: "recording",
    durationMs: null,
    partial: false,
    ...overrides,
  };
  trackStore.set(t.id, t);
  return t;
}

function seedSegment(overrides: Partial<TrackSegment> = {}): TrackSegment {
  const s: TrackSegment = {
    id: "t1",
    trackId: "t1",
    segmentIndex: 0,
    status: "recording",
    durationMs: null,
    createdAt: new Date(0),
    ...overrides,
  };
  segmentStore.set(s.id, s);
  return s;
}

describe("recoverTrack", () => {
  it("throws when the track does not exist", async () => {
    await expect(recoverTrack("missing")).rejects.toThrow();
  });

  it("returns already_complete without touching S3 or DB when status is complete", async () => {
    seedTrack({ status: "complete" });

    const result = await recoverTrack("t1");

    expect(result.outcome).toBe("already_complete");
    expect(result.status).toBe("complete");
    expect(putCalls).toHaveLength(0);
  });

  it("flips to complete when recording.webm already exists in S3", async () => {
    seedTrack();
    seedSegment();
    s3Objects.set(
      "sessions/s1/tracks/t1/recording.webm",
      new Uint8Array([1, 2, 3])
    );

    const result = await recoverTrack("t1");

    expect(result.outcome).toBe("recovered_from_recording");
    expect(result.partial).toBe(false);
    expect(trackStore.get("t1")?.status).toBe("complete");
    expect(putCalls).toHaveLength(0);
  });

  it("stitches contiguous chunks and marks track complete (not partial)", async () => {
    seedTrack();
    seedSegment();
    s3Objects.set(
      "sessions/s1/tracks/t1/0.webm",
      new Uint8Array([0xaa, 0xaa])
    );
    s3Objects.set(
      "sessions/s1/tracks/t1/1.webm",
      new Uint8Array([0xbb, 0xbb])
    );
    s3Objects.set(
      "sessions/s1/tracks/t1/2.webm",
      new Uint8Array([0xcc, 0xcc])
    );

    const result = await recoverTrack("t1");

    expect(result.outcome).toBe("recovered_from_chunks");
    expect(result.partial).toBe(false);
    expect(result.chunkCount).toBe(3);
    expect(result.missingPartNumbers).toEqual([]);

    const written = s3Objects.get(
      "sessions/s1/tracks/t1/segments/t1/stitched/new.webm",
    );
    expect(written).toEqual(
      new Uint8Array([0xaa, 0xaa, 0xbb, 0xbb, 0xcc, 0xcc])
    );
    expect(trackStore.get("t1")?.status).toBe("complete");
    expect(trackStore.get("t1")?.partial).toBe(false);
  });

  it("reads long recovery chunks with bounded concurrency while preserving order", async () => {
    seedTrack();
    seedSegment();
    const chunkCount = 20;
    for (let partNumber = 0; partNumber < chunkCount; partNumber += 1) {
      putS3(
        `sessions/s1/tracks/t1/${partNumber}.webm`,
        new Uint8Array([partNumber]),
      );
    }

    const { getObjectBytes } = (await import("@/lib/s3")) as unknown as {
      getObjectBytes: ReturnType<typeof vi.fn>;
    };
    let activeReads = 0;
    let maxActiveReads = 0;
    getObjectBytes.mockImplementation(async (key: string) => {
      activeReads += 1;
      maxActiveReads = Math.max(maxActiveReads, activeReads);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeReads -= 1;
      const bytes = s3Objects.get(key);
      if (!bytes) throw new Error(`missing object ${key}`);
      return bytes;
    });

    const result = await recoverTrack("t1");

    expect(result.outcome).toBe("recovered_from_chunks");
    expect(maxActiveReads).toBeGreaterThan(1);
    expect(maxActiveReads).toBeLessThanOrEqual(8);
    expect(
      s3Objects.get("sessions/s1/tracks/t1/segments/t1/stitched/new.webm"),
    ).toEqual(new Uint8Array(Array.from({ length: chunkCount }, (_, i) => i)));
  });

  it("flags partial=true when chunks have gaps in the partNumber sequence", async () => {
    seedTrack();
    seedSegment();
    // Missing partNumber 2 in the middle.
    s3Objects.set(
      "sessions/s1/tracks/t1/0.webm",
      new Uint8Array([0xaa])
    );
    s3Objects.set(
      "sessions/s1/tracks/t1/1.webm",
      new Uint8Array([0xbb])
    );
    s3Objects.set(
      "sessions/s1/tracks/t1/3.webm",
      new Uint8Array([0xdd])
    );

    const result = await recoverTrack("t1");

    expect(result.outcome).toBe("recovered_partial");
    expect(result.partial).toBe(true);
    expect(result.missingPartNumbers).toEqual([2]);
    expect(trackStore.get("t1")?.partial).toBe(true);
    expect(trackStore.get("t1")?.status).toBe("complete");

    // Chunks remain in S3 — recovery should not delete them.
    expect(s3Objects.has("sessions/s1/tracks/t1/0.webm")).toBe(true);
    expect(s3Objects.has("sessions/s1/tracks/t1/1.webm")).toBe(true);
    expect(s3Objects.has("sessions/s1/tracks/t1/3.webm")).toBe(true);
  });

  it("does not fail a track that was published while it looked for chunks", async () => {
    seedTrack();
    seedSegment();
    vi.mocked(listTrackSegmentChunkParts).mockImplementationOnce(async () => {
      const track = trackStore.get("t1")!;
      trackStore.set("t1", { ...track, status: "complete", audioRevision: 1 });
      return [];
    });

    const result = await recoverTrack("t1");

    expect(trackStore.get("t1")?.status).toBe("complete");
    expect(result).toMatchObject({ outcome: "already_complete", status: "complete" });
  });

  it("does not fail a track over oversized chunks once its audio changed", async () => {
    seedTrack();
    seedSegment({ id: "t1", segmentIndex: 0, status: "recording" });
    vi.mocked(listTrackSegmentChunkParts).mockImplementationOnce(async () => {
      const track = trackStore.get("t1")!;
      trackStore.set("t1", { ...track, status: "recording", audioRevision: 1 });
      return [{ partNumber: 0, key: "0.webm", size: 2000 }];
    });

    const result = await recoverTrack("t1", { maxStitchBytes: 1000 });

    expect(trackStore.get("t1")?.status).toBe("recording");
    expect(result).toMatchObject({ outcome: "skipped_active", status: "recording" });
  });

  it("marks track failed when nothing exists in S3", async () => {
    seedTrack();
    seedSegment();

    const result = await recoverTrack("t1");

    expect(result.outcome).toBe("failed_no_chunks");
    expect(result.status).toBe("failed");
    expect(trackStore.get("t1")?.status).toBe("failed");
    expect(putCalls).toHaveLength(0);
  });

  it("fails a track whose chunks cannot be played, such as without chunk 0, and keeps them", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    seedTrack();
    seedSegment();
    s3Objects.set(
      "sessions/s1/tracks/t1/1.webm",
      new Uint8Array([0xbb])
    );
    s3Objects.set(
      "sessions/s1/tracks/t1/2.webm",
      new Uint8Array([0xcc])
    );
    isReadableAudio.mockResolvedValueOnce(false);

    const result = await recoverTrack("t1");

    expect(result).toMatchObject({
      outcome: "failed_unreadable",
      status: "failed",
      chunkCount: 2,
    });
    expect(segmentStore.get("t1")?.status).toBe("recording");
    expect(s3Objects.has("sessions/s1/tracks/t1/1.webm")).toBe(true);
    expect(s3Objects.has("sessions/s1/tracks/t1/2.webm")).toBe(true);
    expect(putCalls).toHaveLength(0);
  });

  it("skips chunk-stitch when newest chunk is younger than the gate (active upload race)", async () => {
    seedTrack();
    seedSegment();
    const now = Date.now();
    // Two chunks, newest one 5 seconds old — still actively uploading.
    putS3(
      "sessions/s1/tracks/t1/0.webm",
      new Uint8Array([0xaa]),
      new Date(now - 60_000)
    );
    putS3(
      "sessions/s1/tracks/t1/1.webm",
      new Uint8Array([0xbb]),
      new Date(now - 5_000)
    );

    const result = await recoverTrack("t1", { chunkStitchMinAgeMs: 30_000 });

    expect(result.outcome).toBe("skipped_active");
    expect(result.chunkCount).toBe(2);
    // Track was not touched — still in recording status, still not partial.
    expect(trackStore.get("t1")?.status).toBe("recording");
    expect(trackStore.get("t1")?.partial).toBe(false);
    expect(putCalls).toHaveLength(0);
  });

  it("proceeds with chunk-stitch when newest chunk is older than the gate", async () => {
    seedTrack();
    seedSegment();
    const now = Date.now();
    putS3(
      "sessions/s1/tracks/t1/0.webm",
      new Uint8Array([0xaa]),
      new Date(now - 60_000)
    );
    putS3(
      "sessions/s1/tracks/t1/1.webm",
      new Uint8Array([0xbb]),
      new Date(now - 45_000)
    );

    const result = await recoverTrack("t1", { chunkStitchMinAgeMs: 30_000 });

    expect(result.outcome).toBe("recovered_from_chunks");
    expect(trackStore.get("t1")?.status).toBe("complete");
  });

  it("still recovers from recording.webm even when gate is set (cheap check is unconditional)", async () => {
    seedTrack();
    seedSegment();
    putS3(
      "sessions/s1/tracks/t1/recording.webm",
      new Uint8Array([1, 2, 3]),
      new Date() // very recent
    );

    const result = await recoverTrack("t1", { chunkStitchMinAgeMs: 30_000 });

    expect(result.outcome).toBe("recovered_from_recording");
    expect(trackStore.get("t1")?.status).toBe("complete");
  });

  it("recovers a stuck multi-segment track to one logical artifact", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "complete" });
    seedSegment({ id: "seg-2", segmentIndex: 1, status: "complete", durationMs: 5000 });
    s3Objects.set(
      "sessions/s1/tracks/t1/recording.webm",
      new Uint8Array([1, 2, 3])
    );
    s3Objects.set(
      "sessions/s1/tracks/t1/segments/seg-2/recording.webm",
      new Uint8Array([4, 5, 6])
    );

    const result = await recoverTrack("t1");

    expect(result.outcome).toBe("recovered_from_recording");
    // The materialized logical artifact is authoritative, not either
    // individual segment recording.
    expect(trackStore.get("t1")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/t1/recording.webm",
    });
    expect(materializationMocks.materializeTrack).toHaveBeenCalledWith("t1", {
      partial: false,
      skipMissingSegments: true,
    });
    expect(putCalls).toHaveLength(0);
  });

  it("completes from a non-default segment recording when only it exists", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "recording" });
    seedSegment({ id: "seg-2", segmentIndex: 1, status: "uploading" });
    // The client uploaded the segment blob but died before calling complete.
    s3Objects.set(
      "sessions/s1/tracks/t1/segments/seg-2/recording.webm",
      new Uint8Array([4, 5, 6])
    );

    const result = await recoverTrack("t1");

    expect(result.outcome).toBe("recovered_from_recording");
    expect(trackStore.get("t1")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/t1/recording.webm",
    });
    expect(segmentStore.get("seg-2")?.status).toBe("complete");
    expect(materializationMocks.materializeTrack).toHaveBeenCalledWith("t1", {
      partial: false,
      skipMissingSegments: true,
    });
    expect(putCalls).toHaveLength(0);
  });

  it("marks the default segment complete when stitching default chunks", async () => {
    seedTrack();
    seedSegment({ id: "t1", segmentIndex: 0, status: "recording" });
    s3Objects.set("sessions/s1/tracks/t1/0.webm", new Uint8Array([0xaa]));
    s3Objects.set("sessions/s1/tracks/t1/1.webm", new Uint8Array([0xbb]));

    const result = await recoverTrack("t1");

    expect(result.outcome).toBe("recovered_from_chunks");
    expect(trackStore.get("t1")?.status).toBe("complete");
    // The segment row must agree with the track, otherwise a later segment
    // completion would see this one as forever-pending.
    expect(segmentStore.get("t1")?.status).toBe("complete");
  });

  it("stays pending while the newest segment is a fresh in-flight attempt", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "complete" });
    // A re-record just started: row created moments ago, no final blob yet.
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "recording",
      createdAt: new Date(),
    });
    s3Objects.set(
      "sessions/s1/tracks/t1/recording.webm",
      new Uint8Array([1, 2, 3])
    );

    const result = await recoverTrack("t1", { chunkStitchMinAgeMs: 30_000 });

    // Completing from the older segment here would finalize the session with
    // stale audio while the participant is still recording.
    expect(result.outcome).toBe("skipped_active");
    expect(trackStore.get("t1")?.status).toBe("uploading");
    expect(putCalls).toHaveLength(0);
  });

  it("stays pending while the newest segment has fresh chunk uploads", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "complete" });
    seedSegment({ id: "seg-2", segmentIndex: 1, status: "recording" });
    s3Objects.set(
      "sessions/s1/tracks/t1/recording.webm",
      new Uint8Array([1, 2, 3])
    );
    putS3(
      "sessions/s1/tracks/t1/segments/seg-2/0.webm",
      new Uint8Array([0xaa]),
      new Date(Date.now() - 5_000)
    );

    const result = await recoverTrack("t1", { chunkStitchMinAgeMs: 30_000 });

    expect(result.outcome).toBe("skipped_active");
    expect(trackStore.get("t1")?.status).toBe("uploading");
  });

  it("falls back to an older complete segment only once the newest is stale, flagging partial", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "complete" });
    // The re-record died long ago without producing a final blob.
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "recording",
      createdAt: new Date(Date.now() - 600_000),
    });
    s3Objects.set(
      "sessions/s1/tracks/t1/recording.webm",
      new Uint8Array([1, 2, 3])
    );

    const result = await recoverTrack("t1", { chunkStitchMinAgeMs: 30_000 });

    expect(result.outcome).toBe("recovered_from_recording");
    expect(result.partial).toBe(true);
    // The newest attempt's audio is missing, so the recovered track must be
    // flagged partial rather than silently passing off the older recording.
    expect(trackStore.get("t1")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/t1/recording.webm",
      partial: true,
    });
    expect(materializationMocks.materializeTrack).toHaveBeenCalledWith("t1", {
      partial: true,
      skipMissingSegments: true,
      allowIncompleteLatest: true,
    });
  });

  it("stitches the newest segment's chunks when its final blob is missing", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "complete" });
    // The re-record died after uploading chunks but before the final blob.
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "recording",
      createdAt: new Date(Date.now() - 600_000),
    });
    s3Objects.set(
      "sessions/s1/tracks/t1/recording.webm",
      new Uint8Array([1, 2, 3])
    );
    putS3(
      "sessions/s1/tracks/t1/segments/seg-2/0.webm",
      new Uint8Array([0xaa, 0xaa]),
      new Date(Date.now() - 600_000)
    );
    putS3(
      "sessions/s1/tracks/t1/segments/seg-2/1.webm",
      new Uint8Array([0xbb, 0xbb]),
      new Date(Date.now() - 600_000)
    );

    const result = await recoverTrack("t1", { chunkStitchMinAgeMs: 30_000 });

    // The chunks are the newest attempt's audio — falling back to the older
    // segment would discard a recoverable recording.
    expect(result.outcome).toBe("recovered_from_chunks");
    expect(result.partial).toBe(false);
    expect(
      s3Objects.get("sessions/s1/tracks/t1/segments/seg-2/stitched/new.webm")
    ).toEqual(new Uint8Array([0xaa, 0xaa, 0xbb, 0xbb]));
    expect(segmentStore.get("seg-2")?.status).toBe("complete");
    expect(trackStore.get("t1")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/t1/recording.webm",
      partial: false,
    });
    expect(materializationMocks.materializeTrack).toHaveBeenCalledWith("t1", {
      partial: false,
      skipMissingSegments: true,
    });
  });

  it("flags partial when the newest segment stitch has gaps", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "recording" });
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "recording",
      createdAt: new Date(Date.now() - 600_000),
    });
    putS3(
      "sessions/s1/tracks/t1/segments/seg-2/0.webm",
      new Uint8Array([0xaa]),
      new Date(Date.now() - 600_000)
    );
    // Chunk 1 never landed.
    putS3(
      "sessions/s1/tracks/t1/segments/seg-2/2.webm",
      new Uint8Array([0xcc]),
      new Date(Date.now() - 600_000)
    );

    const result = await recoverTrack("t1", { chunkStitchMinAgeMs: 30_000 });

    expect(result.outcome).toBe("recovered_partial");
    expect(result.partial).toBe(true);
    expect(result.missingPartNumbers).toEqual([1]);
    expect(trackStore.get("t1")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/t1/recording.webm",
      partial: true,
    });
    expect(materializationMocks.materializeTrack).toHaveBeenCalledWith("t1", {
      partial: true,
      skipMissingSegments: true,
    });
  });

  it("retains gapped segment partial state when materialization is retried", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "complete" });
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "recording",
      createdAt: new Date(Date.now() - 600_000),
    });
    putS3(
      "sessions/s1/tracks/t1/segments/seg-2/0.webm",
      new Uint8Array([0xaa]),
      new Date(Date.now() - 600_000),
    );
    putS3(
      "sessions/s1/tracks/t1/segments/seg-2/2.webm",
      new Uint8Array([0xcc]),
      new Date(Date.now() - 600_000),
    );
    materializationMocks.materializeTrack.mockResolvedValueOnce({
      trackId: "t1",
      status: "failed",
      s3Key: "sessions/s1/tracks/t1/recording.webm",
      segmentCount: 2,
      durationMs: null,
    });

    const failed = await recoverTrack("t1", {
      chunkStitchMinAgeMs: 30_000,
    });

    expect(failed).toMatchObject({
      outcome: "failed_materialization",
      partial: true,
    });
    expect(trackStore.get("t1")?.partial).toBe(true);
    expect(segmentStore.get("seg-2")?.status).toBe("complete");

    const retried = await recoverTrack("t1", {
      chunkStitchMinAgeMs: 30_000,
    });

    expect(retried).toMatchObject({
      outcome: "recovered_from_recording",
      status: "complete",
      partial: true,
    });
    expect(trackStore.get("t1")).toMatchObject({
      status: "complete",
      partial: true,
    });
    expect(materializationMocks.materializeTrack).toHaveBeenLastCalledWith(
      "t1",
      {
        partial: true,
        skipMissingSegments: true,
      },
    );
  });

  it("flags partial when stitching default chunks under a dead newer segment", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "recording" });
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "recording",
      createdAt: new Date(Date.now() - 600_000),
    });
    putS3("sessions/s1/tracks/t1/0.webm", new Uint8Array([0xaa]), new Date(0));
    putS3("sessions/s1/tracks/t1/1.webm", new Uint8Array([0xbb]), new Date(0));

    const result = await recoverTrack("t1", { chunkStitchMinAgeMs: 30_000 });

    expect(result.outcome).toBe("recovered_partial");
    expect(result.partial).toBe(true);
    expect(trackStore.get("t1")).toMatchObject({
      status: "complete",
      partial: true,
    });
    expect(materializationMocks.materializeTrack).toHaveBeenCalledWith("t1", {
      partial: true,
      skipMissingSegments: true,
      allowIncompleteLatest: true,
    });
  });

  it("marks failed_too_large when chunk bytes exceed the configured cap", async () => {
    seedTrack();
    seedSegment();
    putS3(
      "sessions/s1/tracks/t1/0.webm",
      new Uint8Array(500),
      new Date(0)
    );
    putS3(
      "sessions/s1/tracks/t1/1.webm",
      new Uint8Array(600),
      new Date(0)
    );

    const result = await recoverTrack("t1", { maxStitchBytes: 1000 });

    expect(result.outcome).toBe("failed_too_large");
    expect(result.status).toBe("failed");
    expect(trackStore.get("t1")?.status).toBe("failed");
    // Chunks must remain in S3 for manual repair.
    expect(s3Objects.has("sessions/s1/tracks/t1/0.webm")).toBe(true);
    expect(s3Objects.has("sessions/s1/tracks/t1/1.webm")).toBe(true);
    expect(putCalls).toHaveLength(0);
  });
});

describe("recoverInterruptedTrackSegments", () => {
  it("invalidates a completed logical artifact before completing an interrupted segment", async () => {
    seedTrack({ status: "complete" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "recording" });
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "complete",
      durationMs: 5000,
    });
    putS3("sessions/s1/tracks/t1/0.webm", new Uint8Array([0xaa]));

    const result = await recoverInterruptedTrackSegments("t1", 1);

    expect(result.recoveredSegmentIds).toEqual(["t1"]);
    expect(segmentStore.get("t1")?.status).toBe("complete");
    expect(trackStore.get("t1")?.status).toBe("uploading");
  });

  it("clears figures measured from the browser's upload when it stitches a source from chunks", async () => {
    seedTrack({ status: "recording" });
    // A concurrent /complete has already stored what it measured from the
    // browser's own upload, and the browser's drift fit.
    seedSegment({
      id: "t1",
      segmentIndex: 0,
      status: "recording",
      encodedMediaDurationMs: 4_617_578,
      encoderFamily: "webkit",
      driftPpm: -520,
      driftStdErrPpm: 2,
      driftSampleCount: 900,
      driftSpanMs: 4_600_000,
      driftEndpointPpm: -518,
      captureWallDurationMs: 4_620_000,
    } as never);
    seedSegment({ id: "seg-2", segmentIndex: 1, status: "complete", durationMs: 5000 });
    putS3("sessions/s1/tracks/t1/0.webm", new Uint8Array([0xaa, 0xaa]));

    await recoverInterruptedTrackSegments("t1", 1);

    // The stitched source is a different file, possibly with gaps: none of
    // those figures describe it. What the recorder did, they still do.
    expect(segmentStore.get("t1")).toMatchObject({
      status: "complete",
      recoveredFromChunks: true,
      encodedMediaDurationMs: null,
      encoderFamily: null,
      driftPpm: null,
      driftStdErrPpm: null,
      driftSampleCount: null,
      driftSpanMs: null,
      driftEndpointPpm: null,
      captureWallDurationMs: 4_620_000,
    });
  });

  it("leaves the segment as it was if recovery dies right after writing the stitched file", async () => {
    seedTrack({ status: "recording" });
    const before = seedSegment({
      id: "t1",
      segmentIndex: 0,
      status: "recording",
      encodedMediaDurationMs: 4_617_578,
      driftPpm: -520,
      driftStdErrPpm: 2,
    } as never);
    seedSegment({ id: "seg-2", segmentIndex: 1, status: "complete", durationMs: 5000 });
    putS3("sessions/s1/tracks/t1/0.webm", new Uint8Array([0xaa, 0xaa]));
    // The stitched file is stored, and then the request dies.
    vi.mocked(putObjectBytes).mockImplementationOnce(async (key, bytes) => {
      s3Objects.set(key, bytes);
      throw new Error("function timed out");
    });

    await expect(recoverInterruptedTrackSegments("t1", 1)).rejects.toThrow(
      "function timed out",
    );

    // The stitched file is not the segment's audio, so the segment is not
    // marked as rebuilt and its figures still hold.
    expect(segmentStore.get("t1")).toEqual(before);
  });

  it("stitches older interrupted chunks into a file of their own", async () => {
    seedTrack({ status: "recording" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "recording" });
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "complete",
      durationMs: 5000,
    });
    putS3(
      "sessions/s1/tracks/t1/0.webm",
      new Uint8Array([0xaa, 0xaa]),
    );
    putS3(
      "sessions/s1/tracks/t1/1.webm",
      new Uint8Array([0xbb, 0xbb]),
    );

    const result = await recoverInterruptedTrackSegments("t1", 1);

    expect(result).toEqual({
      recoveredSegmentIds: ["t1"],
      partial: false,
    });
    expect(
      s3Objects.get(
        "sessions/s1/tracks/t1/segments/t1/stitched/new.webm",
      ),
    ).toEqual(new Uint8Array([0xaa, 0xaa, 0xbb, 0xbb]));
    expect(segmentStore.get("t1")).toMatchObject({
      status: "complete",
      durationMs: null,
    });
    expect(materializationMocks.materializeTrack).not.toHaveBeenCalled();
  });

  it("marks an oversized interrupted segment partial while preserving its chunks", async () => {
    seedTrack({ status: "recording" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "recording" });
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "complete",
      durationMs: 5000,
    });
    putS3("sessions/s1/tracks/t1/0.webm", new Uint8Array(600));
    putS3("sessions/s1/tracks/t1/1.webm", new Uint8Array(600));

    const result = await recoverInterruptedTrackSegments("t1", 1, {
      maxStitchBytes: 1000,
    });

    expect(result).toEqual({
      recoveredSegmentIds: [],
      partial: true,
    });
    expect(trackStore.get("t1")?.partial).toBe(true);
    expect(segmentStore.get("t1")?.status).toBe("recording");
    expect(
      s3Objects.has("sessions/s1/tracks/t1/segments/t1/stitched/new.webm"),
    ).toBe(false);
    expect(s3Objects.has("sessions/s1/tracks/t1/0.webm")).toBe(true);
    expect(s3Objects.has("sessions/s1/tracks/t1/1.webm")).toBe(true);
  });

  it("preserves a gapped interrupted segment's partial state across retries", async () => {
    seedTrack({ status: "recording" });
    seedSegment({ id: "t1", segmentIndex: 0, status: "recording" });
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "complete",
      durationMs: 5000,
    });
    putS3("sessions/s1/tracks/t1/0.webm", new Uint8Array([0xaa]));
    putS3("sessions/s1/tracks/t1/2.webm", new Uint8Array([0xbb]));

    const recovered = await recoverInterruptedTrackSegments("t1", 1);
    const retried = await recoverInterruptedTrackSegments("t1", 1);

    expect(recovered.partial).toBe(true);
    expect(trackStore.get("t1")?.partial).toBe(true);
    expect(segmentStore.get("t1")?.status).toBe("complete");
    expect(retried).toEqual({
      recoveredSegmentIds: [],
      partial: true,
    });
  });
});

describe("recoverStoppedTakeTracks", () => {
  it("keeps failed stopped-take rematerialization retryable after recovering a completed track", async () => {
    seedTrack({
      takeId: "take-1",
      status: "complete",
    });
    seedSegment({ id: "t1", segmentIndex: 0, status: "recording" });
    seedSegment({
      id: "seg-2",
      segmentIndex: 1,
      status: "complete",
      durationMs: 5000,
    });
    putS3("sessions/s1/tracks/t1/0.webm", new Uint8Array([0xaa]));
    putS3("sessions/s1/tracks/t1/1.webm", new Uint8Array([0xbb]));
    putS3(
      "sessions/s1/tracks/t1/segments/seg-2/recording.webm",
      new Uint8Array([0xcc]),
    );
    const remuxSegments = vi
      .fn()
      .mockRejectedValueOnce(new Error("ffmpeg failed"))
      .mockResolvedValue(undefined);
    const { materializeTrack: realMaterializeTrack } = await vi.importActual<
      typeof import("@/lib/track-materialization")
    >("@/lib/track-materialization");
    materializationMocks.materializeTrack.mockImplementation(
      async (trackId, options) =>
        await realMaterializeTrack(trackId, {
          ...options,
          readObjectBytes: async (key) => {
            const bytes = s3Objects.get(key);
            if (!bytes) throw new Error(`missing object ${key}`);
            return bytes;
          },
          writeObjectBytes: async (key, bytes) => {
            putS3(key, bytes);
          },
          remuxSegments,
        }),
    );

    await expect(recoverStoppedTakeTracks("take-1")).rejects.toThrow(
      "failed to materialize",
    );
    expect(segmentStore.get("t1")?.status).toBe("complete");
    expect(trackStore.get("t1")?.status).toBe("failed");

    const retried = await recoverStoppedTakeTracks("take-1");

    expect(retried).toEqual(["t1"]);
    expect(materializationMocks.materializeTrack).toHaveBeenCalledTimes(2);
    expect(remuxSegments).toHaveBeenCalledTimes(2);
    expect(trackStore.get("t1")?.status).toBe("complete");
  });
});
