// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mock = vi.hoisted(() => ({
  track: { id: "track", sessionId: "session", status: "recording", partial: false },
  segment: {
    id: "segment", trackId: "track", status: "recording", segmentIndex: 0,
    createdAt: new Date(0),
  },
  principal: null as { kind: "guest"; sessionId: string; participantId: string } | null,
  presign: vi.fn(async () => "https://storage.example/object"),
}));

vi.mock("@/lib/db", () => ({
  db: {
    // withSessionLock runs its callback inside db.$transaction.
    $executeRaw: async () => 0,
    async $transaction(fn: (tx: unknown) => unknown) {
      return fn(this);
    },
    track: {
      findUnique: vi.fn(async () => ({ ...mock.track })),
      update: vi.fn(async ({ data }: { data: Partial<typeof mock.track> }) => {
        Object.assign(mock.track, data);
        return { ...mock.track };
      }),
      updateMany: vi.fn(async ({ data }: { data: Partial<typeof mock.track> }) => {
        Object.assign(mock.track, data);
        return { count: 1 };
      }),
    },
    trackSegment: {
      findUnique: vi.fn(async () => ({ ...mock.segment })),
      findMany: vi.fn(async () => [{ ...mock.segment }]),
    },
  },
}));

vi.mock("@/lib/auth", () => ({
  resolvePrincipal: vi.fn(async () => mock.principal),
  verifyRecordingUploadToken: vi.fn(async () => ({
    kind: "recording_upload", sessionId: "session", trackId: "track",
  })),
  issueRecordingUploadToken: vi.fn(),
  isLocalTrackSlotId: vi.fn(),
  localTrackSlotParticipantId: vi.fn(),
  principalParticipantId: vi.fn(),
}));

vi.mock("@/lib/track-materialization", () => ({ materializeTrack: vi.fn() }));
vi.mock("@/lib/s3", () => ({
  getPresignedPutUrl: mock.presign,
  trackRecordingKey: () => "recording.webm",
  trackSegmentPrefix: () => "segments/",
  trackSegmentPartKey: () => "segments/0.webm",
  trackSegmentRecordingKey: () => "segments/recording.webm",
  trackSegmentSourceRecordingKey: () => "segments/source.webm",
  trackRecordingExists: vi.fn(async () => false),
  trackSegmentRecordingExists: vi.fn(async () => false),
  trackSegmentSourceRecordingExists: vi.fn(async () => false),
  // Nothing has been uploaded yet, wherever recovery looks.
  listSegmentUploads: vi.fn(async () => []),
  openObject: vi.fn(async () => null),
  trackSegmentFullRecordingKey: () => "segments/full-recording.webm",
  listTrackSegmentChunkParts: vi.fn(async () => []),
  getObjectBytes: vi.fn(),
  putObjectBytes: vi.fn(),
}));

import { recoverTrack } from "@/lib/recovery";
import { POST as presign } from "@/app/api/upload/presign/route";

function finalRequest() {
  return new NextRequest("https://cozytrack.example/api/upload/presign", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Cozytrack-Recording-Token": "retained-upload-capability",
    },
    body: JSON.stringify({
      sessionId: "session", trackId: "track", segmentId: "segment", partNumber: 9999,
    }),
  });
}

beforeEach(() => {
  mock.track.status = "recording";
  mock.principal = null;
  mock.presign.mockClear();
});

describe("mobile final-only recording compatibility gate", () => {
  it.each(["recording-token", "guest-cookie"])(
    "accepts a later native final upload after quiet no-chunk recovery failed the track (%s)",
    async (auth) => {
      if (auth === "guest-cookie") {
        mock.principal = { kind: "guest", sessionId: "session", participantId: "guest" };
      }
      expect((await presign(finalRequest())).status).toBe(200);

      // Actual server recovery and presign functions, with metadata/S3 adapters
      // mocked: the mobile PCM exists only on the phone until its final upload.
      const recovered = await recoverTrack("track", { chunkStitchMinAgeMs: 10 * 60 * 1000 });
      expect(recovered.outcome).toBe("failed_no_chunks");
      expect(mock.track.status).toBe("failed");
      const late = await presign(finalRequest());
      expect(late.status).toBe(200);
      expect(await late.json()).toMatchObject({ trackId: "track", segmentId: "segment" });
      expect(mock.presign).toHaveBeenCalledTimes(2);
    },
  );
});
