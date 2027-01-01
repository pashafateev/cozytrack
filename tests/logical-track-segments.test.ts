import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from "vitest";

type Principal =
  | { kind: "host"; participantId?: string }
  | { kind: "guest"; sessionId: string; name: string; participantId: string };

type RecordingTake = {
  id: string;
  sessionId: string;
  startedAt: Date;
  stoppedAt: Date | null;
  status: string;
};

type Track = {
  id: string;
  sessionId: string;
  takeId?: string | null;
  participantName: string;
  participantId?: string | null;
  s3Key: string;
  status: string;
  durationMs: number | null;
  partial?: boolean;
};

type TrackSegment = {
  id: string;
  trackId: string;
  segmentIndex: number;
  s3Prefix: string;
  status: string;
  durationMs: number | null;
  completedAt?: Date | null;
};

const mocks = vi.hoisted(() => ({
  sessions: new Set<string>(),
  recordingTakes: new Map<string, RecordingTake>(),
  tracks: new Map<string, Track>(),
  segments: new Map<string, TrackSegment>(),
  getPresignedPutUrl: vi.fn(async (key: string) => `https://s3.example/${key}`),
  deleteTrackChunks: vi.fn(async () => undefined),
  deleteTrackSegmentChunks: vi.fn(async () => undefined),
  materializeTrack: vi.fn(),
  recoverInterruptedTrackSegments: vi.fn(),
  resolvePrincipal: vi.fn<() => Promise<Principal | null>>(),
}));

// Stored-file measurement has its own tests; here it reports "not measured".
vi.mock("@/lib/recording-media", () => ({
  measureRecordingFile: async () => ({
    encodedMediaDurationMs: null,
    encoderFamily: null,
  }),
}));

// Whether a file can be played has its own tests; here every file can.
vi.mock("@/lib/audio-check", () => ({ isReadableAudio: async () => true }));

vi.mock("@/lib/db", () => {
  const client = {
    // withSessionLock runs its callback inside db.$transaction and issues a raw
    // advisory-lock query; the mock just needs these to exist and pass through.
    $executeRaw: async () => 0,
    session: {
      findUnique: vi.fn(async ({ where: { id } }: { where: { id: string } }) =>
        mocks.sessions.has(id) ? { id } : null,
      ),
    },
    recordingTake: {
      findUnique: vi.fn(
        async ({ where: { id } }: { where: { id: string } }) => {
          const take = mocks.recordingTakes.get(id);
          return take ? { ...take } : null;
        },
      ),
      findFirst: vi.fn(
        async ({
          where: { sessionId, status },
        }: {
          where: { sessionId: string; status?: string };
        }) => {
          return (
            Array.from(mocks.recordingTakes.values()).find(
              (take) =>
                take.sessionId === sessionId &&
                (status === undefined || take.status === status),
            ) ?? null
          );
        },
      ),
    },
    track: {
      findUnique: vi.fn(
        async ({ where: { id } }: { where: { id: string } }) => {
          const track = mocks.tracks.get(id);
          return track ? { ...track } : null;
        },
      ),
      findFirst: vi.fn(
        async ({
          where: { sessionId, takeId, participantId },
        }: {
          where: {
            sessionId: string;
            takeId?: string | null;
            participantId?: string | null;
          };
        }) => {
          return (
            Array.from(mocks.tracks.values()).find(
              (track) =>
                track.sessionId === sessionId &&
                track.takeId === takeId &&
                track.participantId === participantId,
            ) ?? null
          );
        },
      ),
      create: vi.fn(async ({ data }: { data: Track }) => {
        const track = { ...data, status: "recording", durationMs: null };
        mocks.tracks.set(track.id, track);
        return { ...track };
      }),
      update: vi.fn(
        async ({
          where: { id },
          data,
        }: {
          where: { id: string };
          data: Partial<Track>;
        }) => {
          const existing = mocks.tracks.get(id);
          if (!existing) throw new Error("track not found");
          const updated = { ...existing, ...data };
          mocks.tracks.set(id, updated);
          return { ...updated };
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: {
            id: string;
            status?: { not?: string; in?: string[] };
            segments?: { none: { segmentIndex: { gt: number } } };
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
            where.status?.in !== undefined &&
            !where.status.in.includes(existing.status)
          ) {
            return { count: 0 };
          }
          const noneGt = where.segments?.none?.segmentIndex?.gt;
          if (noneGt !== undefined) {
            const hasNewer = Array.from(mocks.segments.values()).some(
              (segment) =>
                segment.trackId === where.id && segment.segmentIndex > noneGt,
            );
            if (hasNewer) return { count: 0 };
          }
          mocks.tracks.set(where.id, { ...existing, ...data });
          return { count: 1 };
        },
      ),
    },
    trackSegment: {
      count: vi.fn(
        async ({ where: { trackId } }: { where: { trackId: string } }) =>
          Array.from(mocks.segments.values()).filter(
            (segment) => segment.trackId === trackId,
          ).length,
      ),
      findUnique: vi.fn(
        async ({ where: { id } }: { where: { id: string } }) => {
          const segment = mocks.segments.get(id);
          return segment ? { ...segment } : null;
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
      create: vi.fn(async ({ data }: { data: TrackSegment }) => {
        const segment = { ...data, status: "recording", durationMs: null };
        mocks.segments.set(segment.id, segment);
        return { ...segment };
      }),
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
  };
  const tx = {
    ...client,
    track: { ...client.track, findUniqueOrThrow: client.track.findUnique },
    trackSegment: {
      ...client.trackSegment,
      findUniqueOrThrow: client.trackSegment.findUnique,
    },
  };
  return {
    db: { ...tx, $transaction: async (fn: (client: typeof tx) => unknown) => fn(tx) },
  };
});

vi.mock("@/lib/s3", () => ({
  // The recorder's final upload is always stored, and nothing else is.
  openObject: async (key: string) =>
    key.endsWith("/recording.webm") ? { size: 4, body: [new Uint8Array(4)] } : null,
  listSegmentUploads: async () => [],
  listTrackSegmentChunkParts: async () => [],
  leavesUploadKeyToRecorder: () => false,
  trackSegmentRecordingExists: async () => true,
  trackSegmentSourceRecordingExists: async () => false,
  trackSegmentFullRecordingKey: (_s: string, _t: string, segmentId: string) =>
    `${segmentId}/full-recording.webm`,
  trackSegmentSourceRecordingKey: (_s: string, _t: string, segmentId: string) =>
    `${segmentId}/source.webm`,
  getPresignedPutUrl: mocks.getPresignedPutUrl,
  deleteTrackChunks: mocks.deleteTrackChunks,
  deleteTrackSegmentChunks: mocks.deleteTrackSegmentChunks,
  trackPartKey: (sessionId: string, trackId: string, partNumber: number) =>
    `sessions/${sessionId}/tracks/${trackId}/${partNumber}.webm`,
  trackRecordingKey: (sessionId: string, trackId: string) =>
    `sessions/${sessionId}/tracks/${trackId}/recording.webm`,
  trackSegmentPrefix: (sessionId: string, trackId: string, segmentId: string) =>
    segmentId === trackId
      ? `sessions/${sessionId}/tracks/${trackId}/`
      : `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/`,
  trackSegmentPartKey: (
    sessionId: string,
    trackId: string,
    segmentId: string,
    partNumber: number,
  ) =>
    segmentId === trackId
      ? `sessions/${sessionId}/tracks/${trackId}/${partNumber}.webm`
      : `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/${partNumber}.webm`,
  trackSegmentRecordingKey: (
    sessionId: string,
    trackId: string,
    segmentId: string,
  ) =>
    segmentId === trackId
      ? `sessions/${sessionId}/tracks/${trackId}/recording.webm`
      : `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/recording.webm`,
}));

vi.mock("@/lib/track-materialization", () => ({
  materializeTrack: mocks.materializeTrack,
}));

vi.mock("@/lib/recovery", () => ({
  recoverInterruptedTrackSegments: mocks.recoverInterruptedTrackSegments,
}));

vi.mock("@/lib/auth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth")>(
    "@/lib/auth",
  );
  return {
    ...actual,
    resolvePrincipal: mocks.resolvePrincipal,
  };
});

import { NextRequest } from "next/server";
import { POST as presignUpload } from "@/app/api/upload/presign/route";
import { POST as completeUpload } from "@/app/api/upload/complete/route";
import { issueRecordingUploadToken } from "@/lib/auth";
import { db } from "@/lib/db";

function postJson(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): NextRequest {
  return new NextRequest(`http://localhost:3001${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", "test-secret-for-recording-upload-token-123456");
  mocks.sessions.clear();
  mocks.recordingTakes.clear();
  mocks.tracks.clear();
  mocks.segments.clear();
  mocks.sessions.add("s1");
  vi.clearAllMocks();
  mocks.resolvePrincipal.mockResolvedValue(null);
  mocks.recoverInterruptedTrackSegments.mockResolvedValue({
    recoveredSegmentIds: [],
    partial: false,
  });
  mocks.materializeTrack.mockImplementation(async (
    trackId: string,
    options?: { partial?: boolean },
  ) => {
    const track = mocks.tracks.get(trackId);
    if (!track) throw new Error("track not found");
    const segments = Array.from(mocks.segments.values())
      .filter((segment) => segment.trackId === trackId)
      .sort((a, b) => a.segmentIndex - b.segmentIndex);
    const completed = segments.filter((segment) => segment.status === "complete");
    const latest = segments[segments.length - 1];
    if (!latest || latest.status !== "complete") {
      mocks.tracks.set(trackId, { ...track, status: "uploading" });
      return {
        trackId,
        status: "pending",
        s3Key: track.s3Key,
        segmentCount: completed.length,
        durationMs: null,
      };
    }

    const durationMs = completed.some((segment) => segment.durationMs === null)
      ? null
      : completed.reduce((sum, segment) => sum + segment.durationMs!, 0);
    const s3Key = `sessions/${track.sessionId}/tracks/${trackId}/recording.webm`;
    mocks.tracks.set(trackId, {
      ...track,
      status: "complete",
      s3Key,
      durationMs,
      partial: options?.partial ?? false,
    });
    return {
      trackId,
      status: "complete",
      s3Key,
      segmentCount: completed.length,
      durationMs,
    };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("logical track segments", () => {
  it("creates the first physical segment under the new logical track", async () => {
    mocks.recordingTakes.set("take-1", {
      id: "take-1",
      sessionId: "s1",
      startedAt: new Date("2026-06-11T00:00:00.000Z"),
      stoppedAt: null,
      status: "recording",
    });
    mocks.resolvePrincipal.mockResolvedValue({
      kind: "guest",
      sessionId: "s1",
      name: "Cookie Alice",
      participantId: "guest_alice",
    });

    const res = await presignUpload(
      postJson("/api/upload/presign", {
        sessionId: "s1",
        trackId: "track-1",
        partNumber: 0,
        participantName: "Renamed Alice",
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      key: string;
      segmentId: string;
      trackId: string;
    };
    expect(body.trackId).toBe("track-1");
    expect(body.segmentId).toBe("track-1");
    expect(body.key).toBe("sessions/s1/tracks/track-1/0.webm");
    expect(mocks.tracks.get("track-1")).toMatchObject({
      takeId: "take-1",
      participantId: "guest_alice",
    });
    expect(mocks.segments.get("track-1")).toMatchObject({
      trackId: "track-1",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/track-1/",
      status: "recording",
    });
  });

  it("reuses one logical track per participant and take for a later segment", async () => {
    mocks.recordingTakes.set("take-1", {
      id: "take-1",
      sessionId: "s1",
      startedAt: new Date("2026-06-11T00:00:00.000Z"),
      stoppedAt: null,
      status: "recording",
    });
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      takeId: "take-1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.resolvePrincipal.mockResolvedValue({
      kind: "guest",
      sessionId: "s1",
      name: "Cookie Alice",
      participantId: "guest_alice",
    });

    const res = await presignUpload(
      postJson("/api/upload/presign", {
        sessionId: "s1",
        trackId: "new-browser-segment",
        partNumber: 0,
        participantName: "Alice Again",
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      key: string;
      segmentId: string;
      trackId: string;
    };
    expect(body.trackId).toBe("logical-track");
    expect(body.segmentId).toBe("new-browser-segment");
    expect(body.key).toBe(
      "sessions/s1/tracks/logical-track/segments/new-browser-segment/0.webm",
    );
    expect(mocks.tracks.has("new-browser-segment")).toBe(false);
    expect(mocks.segments.get("new-browser-segment")).toMatchObject({
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix:
        "sessions/s1/tracks/logical-track/segments/new-browser-segment/",
      status: "recording",
    });
  });

  it("returns a complete track to recording when a new segment starts", async () => {
    mocks.recordingTakes.set("take-1", {
      id: "take-1",
      sessionId: "s1",
      startedAt: new Date("2026-06-11T00:00:00.000Z"),
      stoppedAt: null,
      status: "recording",
    });
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      takeId: "take-1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "complete",
      durationMs: 1000,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "complete",
      durationMs: 1000,
    });
    mocks.resolvePrincipal.mockResolvedValue({
      kind: "guest",
      sessionId: "s1",
      name: "Cookie Alice",
      participantId: "guest_alice",
    });

    const res = await presignUpload(
      postJson("/api/upload/presign", {
        sessionId: "s1",
        trackId: "new-browser-segment",
        partNumber: 0,
        participantName: "Alice",
      }),
    );

    expect(res.status).toBe(200);
    // While the re-record is in flight the track must not look finished —
    // otherwise finalize/downloads serve the previous recording as if final.
    expect(mocks.tracks.get("logical-track")?.status).toBe("recording");
  });

  it("marks the addressed segment complete when the upload completes", async () => {
    mocks.tracks.set("track-1", {
      id: "track-1",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/track-1/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("track-1", {
      id: "track-1",
      trackId: "track-1",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/track-1/",
      status: "recording",
      durationMs: null,
    });
    const recordingToken = await issueRecordingUploadToken("s1", "track-1");

    const res = await completeUpload(
      postJson(
        "/api/upload/complete",
        { sessionId: "s1", trackId: "track-1", segmentId: "track-1", durationMs: 12345 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(200);
    expect(mocks.segments.get("track-1")).toMatchObject({
      status: "complete",
      durationMs: 12345,
    });
    expect(mocks.tracks.get("track-1")).toMatchObject({
      status: "complete",
      durationMs: 12345,
    });
    expect(mocks.materializeTrack).toHaveBeenCalledWith("track-1");
    expect(mocks.deleteTrackSegmentChunks).toHaveBeenCalledWith(
      "s1",
      "track-1",
      "track-1",
    );
  });

  it("retries materialization when the segment is complete but the track failed", async () => {
    mocks.tracks.set("track-1", {
      id: "track-1",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/track-1/recording.webm",
      status: "failed",
      durationMs: null,
    });
    mocks.segments.set("track-1", {
      id: "track-1",
      trackId: "track-1",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/track-1/",
      status: "complete",
      durationMs: 12345,
    });
    const recordingToken = await issueRecordingUploadToken("s1", "track-1");

    const res = await completeUpload(
      postJson(
        "/api/upload/complete",
        {
          sessionId: "s1",
          trackId: "track-1",
          segmentId: "track-1",
          durationMs: 12345,
        },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(200);
    expect(mocks.materializeTrack).toHaveBeenCalledWith("track-1");
    expect(mocks.tracks.get("track-1")).toMatchObject({
      status: "complete",
      durationMs: 12345,
    });
  });

  it("materializes the logical track once all segments complete", async () => {
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "complete",
      durationMs: 1000,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "complete",
      durationMs: 1000,
    });
    mocks.segments.set("browser-seg-2", {
      id: "browser-seg-2",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/browser-seg-2/",
      status: "recording",
      durationMs: null,
    });
    const recordingToken = await issueRecordingUploadToken("s1", "logical-track");

    const res = await completeUpload(
      postJson(
        "/api/upload/complete",
        {
          sessionId: "s1",
          trackId: "logical-track",
          segmentId: "browser-seg-2",
          durationMs: 5000,
        },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(200);
    expect(mocks.segments.get("browser-seg-2")).toMatchObject({
      status: "complete",
      durationMs: 5000,
    });
    // The logical track must not be demoted back to uploading — with every
    // segment complete it stays finalizable and serves one logical artifact.
    expect(mocks.tracks.get("logical-track")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      durationMs: 6000,
    });
    expect(mocks.materializeTrack).toHaveBeenCalledWith("logical-track");
    expect(mocks.deleteTrackSegmentChunks).toHaveBeenCalledWith(
      "s1",
      "logical-track",
      "browser-seg-2",
    );
  });

  it("keeps the logical track pending while a newer segment is still recording", async () => {
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("browser-seg-2", {
      id: "browser-seg-2",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/browser-seg-2/",
      status: "recording",
      durationMs: null,
    });
    const recordingToken = await issueRecordingUploadToken("s1", "logical-track");

    // The default segment's late completion lands while the newer re-record
    // attempt is still in flight — the track must not look finished yet.
    const defaultSegmentRes = await completeUpload(
      postJson(
        "/api/upload/complete",
        {
          sessionId: "s1",
          trackId: "logical-track",
          segmentId: "logical-track",
          durationMs: 1000,
        },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(defaultSegmentRes.status).toBe(200);
    expect(mocks.tracks.get("logical-track")?.status).toBe("uploading");
    expect(mocks.materializeTrack).not.toHaveBeenCalled();

    const secondSegmentRes = await completeUpload(
      postJson(
        "/api/upload/complete",
        {
          sessionId: "s1",
          trackId: "logical-track",
          segmentId: "browser-seg-2",
          durationMs: 5000,
        },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(secondSegmentRes.status).toBe(200);
    expect(mocks.tracks.get("logical-track")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      durationMs: 6000,
    });
    expect(mocks.materializeTrack).toHaveBeenCalledWith("logical-track");
  });

  it("rejects a segment-scoped token presigning a different segment of the track", async () => {
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("seg-b", {
      id: "seg-b",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/seg-b/",
      status: "recording",
      durationMs: null,
    });
    // Token from the first attempt: scoped to the default segment.
    const recordingToken = await issueRecordingUploadToken(
      "s1",
      "logical-track",
      "logical-track",
    );

    // A stale tab must not be able to write into the newer attempt's objects.
    const res = await presignUpload(
      postJson(
        "/api/upload/presign",
        {
          sessionId: "s1",
          trackId: "logical-track",
          partNumber: 5,
          segmentId: "seg-b",
        },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(401);
  });

  it("rejects a segment-scoped token completing a different segment of the track", async () => {
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("seg-b", {
      id: "seg-b",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/seg-b/",
      status: "recording",
      durationMs: null,
    });
    const recordingToken = await issueRecordingUploadToken(
      "s1",
      "logical-track",
      "logical-track",
    );

    const res = await completeUpload(
      postJson(
        "/api/upload/complete",
        { sessionId: "s1", trackId: "logical-track", segmentId: "seg-b" },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(401);
    expect(mocks.segments.get("seg-b")?.status).toBe("recording");
  });

  it("does not promote the track when a newer segment appears mid-completion", async () => {
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "complete",
      durationMs: 1000,
    });
    mocks.segments.set("browser-seg-2", {
      id: "browser-seg-2",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/browser-seg-2/",
      status: "recording",
      durationMs: null,
    });
    // seg-3 is created concurrently: the completion request's segment read
    // happens before the insert commits, but its track write happens after.
    mocks.segments.set("browser-seg-3", {
      id: "browser-seg-3",
      trackId: "logical-track",
      segmentIndex: 2,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/browser-seg-3/",
      status: "recording",
      durationMs: null,
    });
    (db.trackSegment.findMany as unknown as Mock).mockImplementationOnce(
      async () => [
        { ...mocks.segments.get("logical-track") },
        { ...mocks.segments.get("browser-seg-2"), status: "complete", durationMs: 5000 },
      ],
    );
    const recordingToken = await issueRecordingUploadToken(
      "s1",
      "logical-track",
      "browser-seg-2",
    );

    const res = await completeUpload(
      postJson(
        "/api/upload/complete",
        {
          sessionId: "s1",
          trackId: "logical-track",
          segmentId: "browser-seg-2",
          durationMs: 5000,
        },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(200);
    // Promoting against the stale segment list would make stale audio
    // downloadable while seg-3 is still recording.
    expect(mocks.tracks.get("logical-track")?.status).not.toBe("complete");
  });

  it("rejects a stale recording start after its broadcast take is stopped", async () => {
    // The participant's start was delayed until after recovery stopped take-a.
    // It must not create a brand-new track on that terminal take, even if the
    // room has since started a newer take-b.
    mocks.recordingTakes.set("take-a", {
      id: "take-a",
      sessionId: "s1",
      startedAt: new Date("2026-06-11T00:00:00.000Z"),
      stoppedAt: new Date("2026-06-11T00:05:00.000Z"),
      status: "stopped",
    });
    mocks.recordingTakes.set("take-b", {
      id: "take-b",
      sessionId: "s1",
      startedAt: new Date("2026-06-11T00:06:00.000Z"),
      stoppedAt: null,
      status: "recording",
    });
    mocks.resolvePrincipal.mockResolvedValue({
      kind: "guest",
      sessionId: "s1",
      name: "Cookie Alice",
      participantId: "guest_alice",
    });

    const res = await presignUpload(
      postJson("/api/upload/presign", {
        sessionId: "s1",
        trackId: "track-1",
        partNumber: 0,
        participantName: "Alice",
        takeId: "take-a",
      }),
    );

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      error: expect.stringContaining("no longer active"),
    });
    expect(mocks.tracks.has("track-1")).toBe(false);
  });

  it("rejects a recording start for a take from another session", async () => {
    mocks.recordingTakes.set("other-take", {
      id: "other-take",
      sessionId: "s2",
      startedAt: new Date("2026-06-11T00:00:00.000Z"),
      stoppedAt: null,
      status: "recording",
    });
    mocks.resolvePrincipal.mockResolvedValue({
      kind: "guest",
      sessionId: "s1",
      name: "Cookie Alice",
      participantId: "guest_alice",
    });

    const res = await presignUpload(
      postJson("/api/upload/presign", {
        sessionId: "s1",
        trackId: "track-1",
        partNumber: 0,
        participantName: "Alice",
        takeId: "other-take",
      }),
    );

    expect(res.status).toBe(403);
    expect(mocks.tracks.has("track-1")).toBe(false);
  });

  it("rejects a chunk presign for a segment belonging to another track", async () => {
    mocks.tracks.set("track-a", {
      id: "track-a",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/track-a/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.tracks.set("track-b", {
      id: "track-b",
      sessionId: "s1",
      participantName: "Bob",
      participantId: "guest_bob",
      s3Key: "sessions/s1/tracks/track-b/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("track-a", {
      id: "track-a",
      trackId: "track-a",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/track-a/",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("seg-b", {
      id: "seg-b",
      trackId: "track-b",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/track-b/segments/seg-b/",
      status: "recording",
      durationMs: null,
    });
    const recordingToken = await issueRecordingUploadToken("s1", "track-a");

    // A track-scoped token must not mint writable URLs for another track's
    // segment objects.
    const res = await presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId: "s1", trackId: "track-a", partNumber: 5, segmentId: "seg-b" },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(403);
  });

  it("rejects a chunk presign for an unknown segment", async () => {
    mocks.tracks.set("track-a", {
      id: "track-a",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/track-a/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("track-a", {
      id: "track-a",
      trackId: "track-a",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/track-a/",
      status: "recording",
      durationMs: null,
    });
    const recordingToken = await issueRecordingUploadToken("s1", "track-a");

    const res = await presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId: "s1", trackId: "track-a", partNumber: 5, segmentId: "ghost" },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(404);
  });

  it("retries segment creation when a concurrent start claims the index", async () => {
    mocks.recordingTakes.set("take-1", {
      id: "take-1",
      sessionId: "s1",
      startedAt: new Date("2026-06-11T00:00:00.000Z"),
      stoppedAt: null,
      status: "recording",
    });
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      takeId: "take-1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.resolvePrincipal.mockResolvedValue({
      kind: "guest",
      sessionId: "s1",
      name: "Cookie Alice",
      participantId: "guest_alice",
    });
    // A concurrent start for the same participant/take grabbed the counted
    // segmentIndex first — the unique [trackId, segmentIndex] constraint
    // rejects the first create attempt.
    (db.trackSegment.create as unknown as Mock).mockImplementationOnce(
      async () => {
        const err = new Error(
          "Unique constraint failed on the fields: (`trackId`,`segmentIndex`)",
        ) as Error & { code: string };
        err.code = "P2002";
        throw err;
      },
    );

    const res = await presignUpload(
      postJson("/api/upload/presign", {
        sessionId: "s1",
        trackId: "new-browser-segment",
        partNumber: 0,
        participantName: "Alice",
      }),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { segmentId: string; trackId: string };
    expect(body.trackId).toBe("logical-track");
    expect(body.segmentId).toBe("new-browser-segment");
    expect(mocks.segments.get("new-browser-segment")).toMatchObject({
      trackId: "logical-track",
      status: "recording",
    });
  });

  it("does not demote a complete track when an older segment completes late", async () => {
    // Race outcome state: the newest segment's completion already materialized
    // the track while an older segment's completion was still in flight.
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "complete",
      durationMs: 5000,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("browser-seg-2", {
      id: "browser-seg-2",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/browser-seg-2/",
      status: "recording",
      durationMs: null,
    });
    const recordingToken = await issueRecordingUploadToken("s1", "logical-track");

    const res = await completeUpload(
      postJson(
        "/api/upload/complete",
        {
          sessionId: "s1",
          trackId: "logical-track",
          segmentId: "logical-track",
          durationMs: 1000,
        },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(200);
    // The older completion must not clobber the already-promoted track back
    // to uploading — that would block finalize with every segment complete.
    expect(mocks.tracks.get("logical-track")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
    });
  });

  it("completes the track from the newest segment even when an older segment was abandoned", async () => {
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "recording",
      durationMs: null,
    });
    // The first attempt died without ever completing — its row stays
    // "recording" forever. The re-record supersedes it.
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("browser-seg-2", {
      id: "browser-seg-2",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/browser-seg-2/",
      status: "recording",
      durationMs: null,
    });
    const recordingToken = await issueRecordingUploadToken("s1", "logical-track");

    const res = await completeUpload(
      postJson(
        "/api/upload/complete",
        {
          sessionId: "s1",
          trackId: "logical-track",
          segmentId: "browser-seg-2",
          durationMs: 5000,
        },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(200);
    // The newest attempt is done; the dead older segment must not hold the
    // track in uploading and block finalize.
    expect(mocks.tracks.get("logical-track")).toMatchObject({
      status: "complete",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      durationMs: 5000,
    });
  });

  it("recovers older interrupted segments when the stopped take completes its latest segment", async () => {
    mocks.recordingTakes.set("take-1", {
      id: "take-1",
      sessionId: "s1",
      startedAt: new Date("2026-06-11T00:00:00.000Z"),
      stoppedAt: new Date("2026-06-11T00:05:00.000Z"),
      status: "stopped",
    });
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      takeId: "take-1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("browser-seg-2", {
      id: "browser-seg-2",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/browser-seg-2/",
      status: "recording",
      durationMs: null,
    });
    mocks.recoverInterruptedTrackSegments.mockImplementationOnce(
      async () => {
        const interrupted = mocks.segments.get("logical-track");
        if (interrupted) {
          mocks.segments.set("logical-track", {
            ...interrupted,
            status: "complete",
          });
        }
        return {
          recoveredSegmentIds: ["logical-track"],
          partial: true,
        };
      },
    );
    const recordingToken = await issueRecordingUploadToken(
      "s1",
      "logical-track",
      "browser-seg-2",
    );

    const res = await completeUpload(
      postJson(
        "/api/upload/complete",
        {
          sessionId: "s1",
          trackId: "logical-track",
          segmentId: "browser-seg-2",
          durationMs: 5000,
        },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(200);
    expect(mocks.recoverInterruptedTrackSegments).toHaveBeenCalledWith(
      "logical-track",
      1,
    );
    expect(mocks.segments.get("logical-track")?.status).toBe("complete");
    expect(mocks.segments.get("browser-seg-2")?.status).toBe("complete");
    expect(mocks.materializeTrack).toHaveBeenCalledWith("logical-track", {
      partial: true,
    });
    expect(mocks.tracks.get("logical-track")?.partial).toBe(true);
  });

  it("retries stopped-take recovery before completing the logical track", async () => {
    mocks.recordingTakes.set("take-1", {
      id: "take-1",
      sessionId: "s1",
      startedAt: new Date("2026-06-11T00:00:00.000Z"),
      stoppedAt: new Date("2026-06-11T00:05:00.000Z"),
      status: "stopped",
    });
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      takeId: "take-1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("browser-seg-2", {
      id: "browser-seg-2",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/browser-seg-2/",
      status: "recording",
      durationMs: null,
    });
    mocks.recoverInterruptedTrackSegments
      .mockRejectedValueOnce(new Error("transient S3 failure"))
      .mockImplementationOnce(async () => {
        const interrupted = mocks.segments.get("logical-track");
        if (interrupted) {
          mocks.segments.set("logical-track", {
            ...interrupted,
            status: "complete",
          });
        }
        return {
          recoveredSegmentIds: ["logical-track"],
          partial: false,
        };
      });
    const recordingToken = await issueRecordingUploadToken(
      "s1",
      "logical-track",
      "browser-seg-2",
    );
    const request = () =>
      completeUpload(
        postJson(
          "/api/upload/complete",
          {
            sessionId: "s1",
            trackId: "logical-track",
            segmentId: "browser-seg-2",
            durationMs: 5000,
          },
          { "x-cozytrack-recording-token": recordingToken },
        ),
      );

    const failed = await request();

    expect(failed.status).toBe(500);
    expect(mocks.materializeTrack).not.toHaveBeenCalled();
    expect(mocks.deleteTrackSegmentChunks).not.toHaveBeenCalled();
    expect(mocks.tracks.get("logical-track")?.status).toBe("recording");
    expect(mocks.segments.get("browser-seg-2")?.status).toBe("complete");

    const retried = await request();

    expect(retried.status).toBe(200);
    expect(mocks.recoverInterruptedTrackSegments).toHaveBeenCalledTimes(2);
    expect(mocks.segments.get("logical-track")?.status).toBe("complete");
    expect(mocks.materializeTrack).toHaveBeenCalledTimes(1);
    expect(mocks.tracks.get("logical-track")?.status).toBe("complete");
    expect(mocks.deleteTrackSegmentChunks).toHaveBeenCalledTimes(1);
  });

  it("retries stopped-take recovery when the logical track is already complete", async () => {
    mocks.recordingTakes.set("take-1", {
      id: "take-1",
      sessionId: "s1",
      startedAt: new Date("2026-06-11T00:00:00.000Z"),
      stoppedAt: new Date("2026-06-11T00:05:00.000Z"),
      status: "stopped",
    });
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      takeId: "take-1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "complete",
      durationMs: 5000,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("browser-seg-2", {
      id: "browser-seg-2",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/browser-seg-2/",
      status: "complete",
      durationMs: 5000,
    });
    mocks.recoverInterruptedTrackSegments
      .mockRejectedValueOnce(new Error("transient S3 failure"))
      .mockImplementationOnce(async () => {
        const interrupted = mocks.segments.get("logical-track");
        if (interrupted) {
          mocks.segments.set("logical-track", {
            ...interrupted,
            status: "complete",
          });
        }
        return {
          recoveredSegmentIds: ["logical-track"],
          partial: false,
        };
      });
    const recordingToken = await issueRecordingUploadToken(
      "s1",
      "logical-track",
      "browser-seg-2",
    );
    const request = () =>
      completeUpload(
        postJson(
          "/api/upload/complete",
          {
            sessionId: "s1",
            trackId: "logical-track",
            segmentId: "browser-seg-2",
            durationMs: 5000,
          },
          { "x-cozytrack-recording-token": recordingToken },
        ),
      );

    const failed = await request();

    expect(failed.status).toBe(500);
    expect(mocks.recoverInterruptedTrackSegments).toHaveBeenCalledTimes(1);
    expect(mocks.materializeTrack).not.toHaveBeenCalled();
    expect(mocks.tracks.get("logical-track")?.status).toBe("complete");
    expect(mocks.segments.get("browser-seg-2")?.status).toBe("complete");

    const retried = await request();

    expect(retried.status).toBe(200);
    expect(mocks.recoverInterruptedTrackSegments).toHaveBeenCalledTimes(2);
    expect(mocks.segments.get("logical-track")?.status).toBe("complete");
    expect(mocks.materializeTrack).toHaveBeenCalledTimes(1);
    expect(mocks.tracks.get("logical-track")?.status).toBe("complete");
    expect(mocks.deleteTrackSegmentChunks).toHaveBeenCalledTimes(1);
  });

  it("does not recover sibling segments while the take is still active", async () => {
    mocks.recordingTakes.set("take-1", {
      id: "take-1",
      sessionId: "s1",
      startedAt: new Date("2026-06-11T00:00:00.000Z"),
      stoppedAt: null,
      status: "recording",
    });
    mocks.tracks.set("logical-track", {
      id: "logical-track",
      sessionId: "s1",
      takeId: "take-1",
      participantName: "Alice",
      participantId: "guest_alice",
      s3Key: "sessions/s1/tracks/logical-track/recording.webm",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("logical-track", {
      id: "logical-track",
      trackId: "logical-track",
      segmentIndex: 0,
      s3Prefix: "sessions/s1/tracks/logical-track/",
      status: "recording",
      durationMs: null,
    });
    mocks.segments.set("browser-seg-2", {
      id: "browser-seg-2",
      trackId: "logical-track",
      segmentIndex: 1,
      s3Prefix: "sessions/s1/tracks/logical-track/segments/browser-seg-2/",
      status: "recording",
      durationMs: null,
    });
    const recordingToken = await issueRecordingUploadToken(
      "s1",
      "logical-track",
      "browser-seg-2",
    );

    const res = await completeUpload(
      postJson(
        "/api/upload/complete",
        {
          sessionId: "s1",
          trackId: "logical-track",
          segmentId: "browser-seg-2",
          durationMs: 5000,
        },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(res.status).toBe(200);
    expect(mocks.recoverInterruptedTrackSegments).not.toHaveBeenCalled();
    expect(mocks.segments.get("logical-track")?.status).toBe("recording");
  });
});
