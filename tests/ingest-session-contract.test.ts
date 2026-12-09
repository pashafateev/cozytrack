import { beforeEach, describe, expect, it, vi } from "vitest";

// Contract for GET /api/ingest/sessions/:id (issue #142): every field the
// endpoint returned before is still there, unchanged, and each track now also
// carries its segments with capture and drift measurements.

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  db: { session: { findUnique: mocks.findUnique } },
}));

import { NextRequest } from "next/server";
import { GET as getIngestSession } from "@/app/api/ingest/sessions/[id]/route";
import { GET as getBrowserSession } from "@/app/api/sessions/[id]/route";

vi.mock("@/lib/auth", () => ({
  AUTH_COOKIES: { host: "ct_host", guest: "ct_guest" },
  resolvePrincipal: vi.fn(async () => ({ kind: "host" })),
  verifyHostCookie: vi.fn(async () => ({ kind: "host" })),
}));

const SAFARI_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

// The Track columns the endpoint has always returned (a raw Track row).
const legacyTrack = {
  id: "track-guest",
  sessionId: "session-1",
  takeId: "take-1",
  participantName: "Guest",
  participantId: "guest_1",
  s3Key: "sessions/session-1/tracks/track-guest/recording.webm",
  durationMs: 4_620_050,
  format: "webm",
  status: "complete",
  s3PurgedAt: null,
  deviceLabel: "MacBook Pro Microphone",
  deviceId: "default",
  isBuiltInMic: true,
  sessionStartedAt: new Date("2026-12-07T18:00:00.000Z"),
  partial: false,
  createdAt: new Date("2026-12-07T18:00:01.000Z"),
  updatedAt: new Date("2026-12-07T19:17:30.000Z"),
};

const segmentRow = {
  id: "track-guest",
  segmentIndex: 0,
  status: "complete",
  startedAt: new Date("2026-12-07T18:00:01.000Z"),
  completedAt: new Date("2026-12-07T19:17:30.000Z"),
  durationMs: 4_620_050,
  recoveredFromChunks: false,
  captureWallDurationMs: 4_620_000,
  encodedMediaDurationMs: 4_617_578,
  driftPpm: -524.2,
  driftStdErrPpm: 1.3,
  driftSampleCount: 923,
  driftSpanMs: 4_610_000,
  driftEndpointPpm: -521.6,
  recorderUserAgent: SAFARI_UA,
  encoderFamily: "webkit",
};

const sessionRow = {
  id: "session-1",
  name: "Episode",
  status: "ready",
  finalizedAt: new Date("2026-12-07T19:20:00.000Z"),
  createdAt: new Date("2026-12-07T17:55:00.000Z"),
  updatedAt: new Date("2026-12-07T19:20:00.000Z"),
};

function json(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

async function ingestDetail() {
  const res = await getIngestSession(
    new NextRequest("http://localhost/api/ingest/sessions/session-1"),
    { params: Promise.resolve({ id: "session-1" }) },
  );
  return { res, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  // Mirror Prisma: related rows are returned only when the query asks for them.
  mocks.findUnique.mockImplementation(
    async (args: { include?: { tracks?: { include?: { segments?: unknown } } } }) => ({
      ...sessionRow,
      tracks: [
        args.include?.tracks?.include?.segments
          ? { ...legacyTrack, segments: [segmentRow] }
          : { ...legacyTrack },
      ],
    }),
  );
});

describe("GET /api/ingest/sessions/:id contract", () => {
  it("keeps every existing session and track field unchanged", async () => {
    const { res, body } = await ingestDetail();

    expect(res.status).toBe(200);
    expect(body).toMatchObject(json(sessionRow) as object);
    const [track] = body.tracks as Array<Record<string, unknown>>;
    expect(track).toMatchObject(json(legacyTrack) as object);
  });

  it("adds segment count and per-segment timing, drift and recorder fields", async () => {
    const { body } = await ingestDetail();
    const [track] = body.tracks as Array<Record<string, unknown>>;

    expect(track.segmentCount).toBe(1);
    expect(track.segments).toEqual([
      {
        id: "track-guest",
        segmentIndex: 0,
        status: "complete",
        startedAt: "2026-12-07T18:00:01.000Z",
        completedAt: "2026-12-07T19:17:30.000Z",
        durationMs: 4_620_050,
        recoveredFromChunks: false,
        captureWallDurationMs: 4_620_000,
        encodedMediaDurationMs: 4_617_578,
        driftPpm: -524.2,
        driftStdErrPpm: 1.3,
        driftSampleCount: 923,
        driftSpanMs: 4_610_000,
        driftEndpointPpm: -521.6,
        recorderUserAgent: SAFARI_UA,
        encoderFamily: "webkit",
      },
    ]);
  });

  it("asks only for the documented segment fields, in segment order", async () => {
    await ingestDetail();

    const segments = mocks.findUnique.mock.calls[0][0].include.tracks.include.segments;
    expect(segments.orderBy).toEqual({ segmentIndex: "asc" });
    expect(Object.keys(segments.select).sort()).toEqual(Object.keys(segmentRow).sort());
  });

  it("returns 404 for an unknown session", async () => {
    mocks.findUnique.mockResolvedValue(null);

    const { res } = await ingestDetail();

    expect(res.status).toBe(404);
  });

  it("does not add recorder details to the browser-facing session endpoint", async () => {
    const res = await getBrowserSession(
      new NextRequest("http://localhost/api/sessions/session-1"),
      { params: Promise.resolve({ id: "session-1" }) },
    );
    const body = (await res.json()) as { tracks: Array<Record<string, unknown>> };

    expect(res.status).toBe(200);
    expect(body.tracks[0]).not.toHaveProperty("segments");
    expect(body.tracks[0]).not.toHaveProperty("segmentCount");
  });
});
