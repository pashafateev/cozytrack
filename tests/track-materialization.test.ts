import { beforeEach, describe, expect, it, vi } from "vitest";

type Track = {
  id: string;
  sessionId: string;
  s3Key: string;
  status: string;
  durationMs: number | null;
  partial?: boolean;
  audioRevision?: number;
};

type TrackSegment = {
  id: string;
  trackId: string;
  segmentIndex: number;
  status: string;
  durationMs: number | null;
};

const mocks = vi.hoisted(() => ({
  tracks: new Map<string, Track>(),
  segments: new Map<string, TrackSegment>(),
  readObjectBytes: vi.fn<(key: string) => Promise<Uint8Array>>(),
  writeObjectBytes: vi.fn<(key: string, bytes: Uint8Array) => Promise<void>>(),
  remuxSegments: vi.fn<
    (input: { sourceKeys: string[]; outputKey: string }) => Promise<void>
  >(),
  trackSegmentRecordingExists: vi.fn<
    (sessionId: string, trackId: string, segmentId: string) => Promise<boolean>
  >(),
  trackSegmentSourceRecordingExists: vi.fn<
    (sessionId: string, trackId: string, segmentId: string) => Promise<boolean>
  >(),
}));

// Whether a file can be played has its own tests; here every file can.
vi.mock("@/lib/audio-check", () => ({ isReadableAudio: async () => true }));

vi.mock("@/lib/db", () => ({
  db: {
    // withSessionLock runs its callback inside db.$transaction.
    $executeRaw: async () => 0,
    async $transaction(fn: (tx: unknown) => unknown) {
      return fn(this);
    },
    track: {
      findUnique: vi.fn(async ({ where: { id } }: { where: { id: string } }) => {
        const track = mocks.tracks.get(id);
        return track ? { ...track } : null;
      }),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: {
            id: string;
            status?: { not?: string };
            audioRevision?: number;
          };
          data: Partial<Track>;
        }) => {
          const existing = mocks.tracks.get(where.id);
          if (!existing) return { count: 0 };
          if (
            where.status?.not !== undefined &&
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
          const updated = { ...existing, ...data };
          mocks.tracks.set(where.id, updated);
          return { count: 1 };
        },
      ),
    },
    trackSegment: {
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { id: string | { in: string[] }; recoveredFromChunks?: boolean };
          data: Partial<TrackSegment>;
        }) => {
          // Publishing only touches segments rebuilt from chunks: none here.
          if (typeof where.id !== "string") return { count: 0 };
          const existing = mocks.segments.get(where.id);
          if (!existing) return { count: 0 };
          mocks.segments.set(where.id, { ...existing, ...data });
          return { count: 1 };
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
          const list = Array.from(mocks.segments.values())
            .filter((segment) => segment.trackId === trackId)
            .sort((a, b) => a.segmentIndex - b.segmentIndex)
            .map((segment) => ({ ...segment }));
          if (orderBy?.segmentIndex === "desc") list.reverse();
          return list;
        },
      ),
      update: vi.fn(
        async ({
          where: { id },
          data,
        }: {
          where: { id: string };
          data: Partial<TrackSegment>;
        }) => {
          const existing = mocks.segments.get(id);
          if (!existing) throw new Error("segment not found");
          const updated = { ...existing, ...data };
          mocks.segments.set(id, updated);
          return { ...updated };
        },
      ),
    },
  },
}));

vi.mock("@/lib/s3", () => ({
  openObject: async () => ({ size: 3, body: [new Uint8Array(3)] }),
  getObjectBytes: mocks.readObjectBytes,
  putObjectBytes: mocks.writeObjectBytes,
  deleteObject: vi.fn(async () => undefined),
  newTrackBuildKey: (sessionId: string, trackId: string) =>
    `sessions/${sessionId}/tracks/${trackId}/builds/new.webm`,
  trackRecordingKey: (sessionId: string, trackId: string) =>
    `sessions/${sessionId}/tracks/${trackId}/recording.webm`,
  trackSegmentSourceRecordingKey: (
    sessionId: string,
    trackId: string,
    segmentId: string,
  ) =>
    `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/recording.webm`,
  trackSegmentSourceRecordingExists: mocks.trackSegmentSourceRecordingExists,
  trackSegmentRecordingKey: (
    sessionId: string,
    trackId: string,
    segmentId: string,
  ) =>
    segmentId === trackId
      ? `sessions/${sessionId}/tracks/${trackId}/recording.webm`
      : `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/recording.webm`,
  trackSegmentRecordingExists: mocks.trackSegmentRecordingExists,
}));

import { materializeTrack } from "@/lib/track-materialization";

function seedTrack(overrides: Partial<Track> = {}) {
  mocks.tracks.set("track-1", {
    id: "track-1",
    sessionId: "s1",
    s3Key: "sessions/s1/tracks/track-1/recording.webm",
    status: "uploading",
    durationMs: null,
    audioRevision: 1,
    ...overrides,
  });
}

function seedSegment(overrides: Partial<TrackSegment> = {}) {
  const segment: TrackSegment = {
    id: overrides.id ?? "track-1",
    trackId: "track-1",
    segmentIndex: overrides.segmentIndex ?? 0,
    status: "complete",
    durationMs: 1000,
    ...overrides,
  };
  mocks.segments.set(segment.id, segment);
}

beforeEach(() => {
  mocks.tracks.clear();
  mocks.segments.clear();
  vi.clearAllMocks();
  mocks.readObjectBytes.mockResolvedValue(new Uint8Array([1, 2, 3]));
  mocks.writeObjectBytes.mockResolvedValue(undefined);
  mocks.remuxSegments.mockResolvedValue(undefined);
  mocks.trackSegmentRecordingExists.mockResolvedValue(true);
  mocks.trackSegmentSourceRecordingExists.mockResolvedValue(false);
});

describe("materializeTrack", () => {
  it("marks a complete one-segment default track complete without remuxing", async () => {
    seedTrack();
    seedSegment({ id: "track-1", durationMs: 12345 });

    const result = await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
    });

    expect(result).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/track-1/recording.webm",
      segmentCount: 1,
    });
    expect(mocks.tracks.get("track-1")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/track-1/recording.webm",
      durationMs: 12345,
    });
    expect(mocks.readObjectBytes).not.toHaveBeenCalled();
    expect(mocks.writeObjectBytes).not.toHaveBeenCalled();
    expect(mocks.remuxSegments).not.toHaveBeenCalled();
  });

  it("marks the track failed when the lone segment completed without an uploaded artifact", async () => {
    // A slot concluded after its recorder never started completes its segment
    // with no recording.webm ever uploaded. The default segment shares the
    // logical output key, so the no-copy fast path above would otherwise mark
    // the track complete with a nonexistent artifact (phantom-complete).
    seedTrack();
    seedSegment({ id: "track-1", durationMs: null });
    mocks.trackSegmentRecordingExists.mockResolvedValue(false);

    const result = await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
    });

    expect(result).toMatchObject({ status: "failed" });
    expect(mocks.tracks.get("track-1")).toMatchObject({ status: "failed" });
    expect(mocks.writeObjectBytes).not.toHaveBeenCalled();
    expect(mocks.remuxSegments).not.toHaveBeenCalled();
  });

  it("remuxes multiple completed segments into a new file", async () => {
    seedTrack();
    seedSegment({ id: "track-1", segmentIndex: 0, durationMs: 1000 });
    seedSegment({ id: "segment-2", segmentIndex: 1, durationMs: 5000 });

    const result = await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
    });

    expect(mocks.remuxSegments).toHaveBeenCalledWith({
      sourceKeys: [
        "sessions/s1/tracks/track-1/recording.webm",
        "sessions/s1/tracks/track-1/segments/segment-2/recording.webm",
      ],
      outputKey: "sessions/s1/tracks/track-1/builds/new.webm",
    });
    expect(result).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/track-1/builds/new.webm",
      segmentCount: 2,
    });
    expect(mocks.tracks.get("track-1")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/track-1/builds/new.webm",
      durationMs: 6000,
    });
  });

  it("prefers a default segment source set aside before the upload key was reused", async () => {
    seedTrack();
    seedSegment({ id: "track-1", segmentIndex: 0, durationMs: 1000 });
    seedSegment({ id: "segment-2", segmentIndex: 1, durationMs: 5000 });

    const defaultUploadKey = "sessions/s1/tracks/track-1/recording.webm";
    const defaultSourceKey =
      "sessions/s1/tracks/track-1/segments/track-1/recording.webm";
    const secondSegmentKey =
      "sessions/s1/tracks/track-1/segments/segment-2/recording.webm";
    const thirdSegmentKey =
      "sessions/s1/tracks/track-1/segments/segment-3/recording.webm";
    const objects = new Map<string, Uint8Array>([
      [defaultUploadKey, new Uint8Array([9])],
      [defaultSourceKey, new Uint8Array([1])],
      [secondSegmentKey, new Uint8Array([2])],
      [thirdSegmentKey, new Uint8Array([3])],
    ]);
    mocks.trackSegmentSourceRecordingExists.mockImplementation(
      async (_sessionId, _trackId, segmentId) =>
        segmentId === "track-1" && objects.has(defaultSourceKey),
    );
    mocks.readObjectBytes.mockImplementation(async (key) => {
      const bytes = objects.get(key);
      if (!bytes) throw new Error(`missing ${key}`);
      return bytes;
    });
    mocks.writeObjectBytes.mockImplementation(async (key, bytes) => {
      objects.set(key, bytes);
    });

    await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
    });

    expect(mocks.writeObjectBytes).not.toHaveBeenCalled();
    expect(mocks.remuxSegments).toHaveBeenLastCalledWith({
      sourceKeys: [defaultSourceKey, secondSegmentKey],
      outputKey: "sessions/s1/tracks/track-1/builds/new.webm",
    });

    seedSegment({ id: "segment-3", segmentIndex: 2, durationMs: 7000 });
    mocks.readObjectBytes.mockClear();
    mocks.writeObjectBytes.mockClear();
    mocks.remuxSegments.mockClear();

    await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
    });

    expect(mocks.readObjectBytes).not.toHaveBeenCalledWith(defaultUploadKey);
    expect(mocks.remuxSegments).toHaveBeenCalledWith({
      sourceKeys: [defaultSourceKey, secondSegmentKey, thirdSegmentKey],
      outputKey: "sessions/s1/tracks/track-1/builds/new.webm",
    });
  });

  it("does not mark the logical track complete when remuxing fails", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "track-1", segmentIndex: 0, durationMs: 1000 });
    seedSegment({ id: "segment-2", segmentIndex: 1, durationMs: 5000 });
    mocks.remuxSegments.mockRejectedValueOnce(new Error("ffmpeg failed"));

    const result = await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
    });

    expect(result).toMatchObject({
      status: "failed",
      s3Key: "sessions/s1/tracks/track-1/recording.webm",
      segmentCount: 2,
    });
    expect(mocks.tracks.get("track-1")).toMatchObject({
      status: "failed",
    });
    expect(mocks.tracks.get("track-1")?.status).not.toBe("complete");
  });

  it("does not mark failed when a newer segment appears before remux failure", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "track-1", segmentIndex: 0, durationMs: 1000 });
    seedSegment({ id: "segment-2", segmentIndex: 1, durationMs: 5000 });
    mocks.remuxSegments.mockImplementationOnce(async () => {
      seedSegment({ id: "segment-3", segmentIndex: 2, status: "recording" });
      const track = mocks.tracks.get("track-1");
      if (track) {
        mocks.tracks.set("track-1", {
          ...track,
          status: "recording",
          audioRevision: 2,
        });
      }
      throw new Error("ffmpeg failed");
    });

    const result = await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
    });

    expect(result).toMatchObject({
      status: "superseded",
      s3Key: "sessions/s1/tracks/track-1/recording.webm",
      segmentCount: 2,
    });
    expect(mocks.tracks.get("track-1")).toMatchObject({
      status: "recording",
    });
  });

  it("skips missing completed segment artifacts for recovery materialization", async () => {
    seedTrack({ status: "uploading" });
    seedSegment({ id: "track-1", segmentIndex: 0, durationMs: 1000 });
    seedSegment({ id: "segment-2", segmentIndex: 1, durationMs: 5000 });
    mocks.trackSegmentRecordingExists.mockImplementation(
      async (_sessionId, _trackId, segmentId) => segmentId === "segment-2",
    );

    const result = await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
      skipMissingSegments: true,
    });

    expect(result).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/track-1/segments/segment-2/recording.webm",
      segmentCount: 1,
    });
    expect(mocks.writeObjectBytes).not.toHaveBeenCalled();
    expect(mocks.remuxSegments).not.toHaveBeenCalled();
    expect(mocks.tracks.get("track-1")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/track-1/segments/segment-2/recording.webm",
      durationMs: 5000,
      partial: true,
    });
  });

  it("preserves an existing partial marker when rematerialization is retried", async () => {
    seedTrack({ status: "uploading", partial: true });
    seedSegment({ id: "track-1", segmentIndex: 0, durationMs: 1000 });
    seedSegment({ id: "segment-2", segmentIndex: 1, durationMs: 5000 });
    mocks.remuxSegments.mockRejectedValueOnce(new Error("ffmpeg failed"));

    const failed = await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
    });

    expect(failed.status).toBe("failed");
    expect(mocks.tracks.get("track-1")).toMatchObject({
      status: "failed",
      partial: true,
    });

    const retried = await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
    });

    expect(retried.status).toBe("complete");
    expect(mocks.tracks.get("track-1")).toMatchObject({
      status: "complete",
      partial: true,
    });
  });

  it("does not clear a partial marker written during materialization", async () => {
    seedTrack({ status: "uploading", partial: false });
    seedSegment({ id: "track-1", segmentIndex: 0, durationMs: 1000 });
    seedSegment({ id: "segment-2", segmentIndex: 1, durationMs: 5000 });
    mocks.remuxSegments.mockImplementationOnce(async () => {
      const track = mocks.tracks.get("track-1");
      if (track) {
        mocks.tracks.set("track-1", { ...track, partial: true });
      }
    });

    const result = await materializeTrack("track-1", {
      readObjectBytes: mocks.readObjectBytes,
      writeObjectBytes: mocks.writeObjectBytes,
      remuxSegments: mocks.remuxSegments,
    });

    expect(result.status).toBe("complete");
    expect(mocks.tracks.get("track-1")).toMatchObject({
      status: "complete",
      partial: true,
    });
  });
});
