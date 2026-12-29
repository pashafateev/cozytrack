import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpegStaticPath from "ffmpeg-static";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Issue #232: which file is a segment's audio is recorded, only after that
// file has been read, and a recorder's own file always wins over a stitched one.

type Modules = {
  auth: typeof import("@/lib/auth");
  completeUpload: typeof import("@/app/api/upload/complete/route").POST;
  presignUpload: typeof import("@/app/api/upload/presign/route").POST;
  db: typeof import("@/lib/db").db;
  recovery: typeof import("@/lib/recovery");
  materializeTrack: typeof import("@/lib/track-materialization").materializeTrack;
  sessions: typeof import("@/lib/sessions");
  s3: typeof import("@/lib/s3");
};

let m: Modules;
let low: Uint8Array;
let high: Uint8Array;
/** Starts like a recording, holds a moment of audio, and is garbage after that. */
let damaged: Uint8Array;
const cleanupSessions = new Set<string>();

function bucket(): string {
  const name = process.env.S3_BUCKET_NAME ?? "";
  if (!/(ci|test|local)/i.test(name)) {
    throw new Error(`Refusing to use non-test bucket: ${name}`);
  }
  return name;
}

async function makeWebm(frequency: number, seconds: number) {
  const dir = await mkdtemp(join(tmpdir(), "cozytrack-segment-audio-"));
  try {
    const output = join(dir, "tone.webm");
    await promisify(execFile)(
      process.env.FFMPEG_PATH ?? ffmpegStaticPath ?? "ffmpeg",
      [
        "-y", "-loglevel", "error", "-f", "lavfi",
        "-i", `sine=frequency=${frequency}:duration=${seconds}`,
        "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", output,
      ],
    );
    return new Uint8Array(await readFile(output));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

beforeAll(async () => {
  if (process.env.COZYTRACK_INTEGRATION_TEST !== "1") {
    throw new Error("Set COZYTRACK_INTEGRATION_TEST=1 to run integration tests");
  }
  if (!/(localhost|127\.0\.0\.1)/.test(process.env.DATABASE_URL ?? "")) {
    throw new Error("Integration tests require a local throwaway DATABASE_URL");
  }
  const s3 = await import("@/lib/s3");
  try {
    await s3.s3.send(new HeadBucketCommand({ Bucket: bucket() }));
  } catch {
    await s3.s3.send(new CreateBucketCommand({ Bucket: bucket() }));
  }
  m = {
    auth: await import("@/lib/auth"),
    completeUpload: (await import("@/app/api/upload/complete/route")).POST,
    presignUpload: (await import("@/app/api/upload/presign/route")).POST,
    db: (await import("@/lib/db")).db,
    recovery: await import("@/lib/recovery"),
    materializeTrack: (await import("@/lib/track-materialization")).materializeTrack,
    sessions: await import("@/lib/sessions"),
    s3,
  };
  [low, high] = await Promise.all([makeWebm(440, 2), makeWebm(660, 3)]);
  damaged = new Uint8Array(40_000).fill(0x55);
  damaged.set(low.slice(0, 2000));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const sessionId of cleanupSessions) {
    await m.db.track.deleteMany({ where: { sessionId } });
    await m.db.recordingTake.deleteMany({ where: { sessionId } });
    await m.db.session.deleteMany({ where: { id: sessionId } });
    await m.s3.deleteSessionObjects(sessionId);
  }
  cleanupSessions.clear();
});

type SeedSegment = {
  /** Stored where the recorder uploads today. */
  bytes?: Uint8Array;
  chunks?: Record<number, Uint8Array>;
  data?: Record<string, unknown>;
};

async function seedTrack(segments: SeedSegment[], track: Record<string, unknown> = {}) {
  const sessionId = `it-${randomUUID()}`;
  const trackId = `track-${randomUUID()}`;
  cleanupSessions.add(sessionId);
  await m.db.session.create({ data: { id: sessionId, name: "Segment audio" } });
  await m.db.track.create({
    data: {
      id: trackId, sessionId, participantName: "Guest",
      s3Key: m.s3.trackRecordingKey(sessionId, trackId),
      status: "recording", audioRevision: 1, ...track,
    },
  });
  const ids: string[] = [];
  for (const [index, segment] of segments.entries()) {
    const id = index === 0 ? trackId : `segment-${randomUUID()}`;
    ids.push(id);
    await m.db.trackSegment.create({
      data: {
        id, trackId, segmentIndex: index,
        s3Prefix: m.s3.trackSegmentPrefix(sessionId, trackId, id),
        ...segment.data,
      },
    });
    if (segment.bytes) {
      await m.s3.putObjectBytes(m.s3.trackSegmentRecordingKey(sessionId, trackId, id), segment.bytes);
    }
    for (const [part, bytes] of Object.entries(segment.chunks ?? {})) {
      await m.s3.putObjectBytes(m.s3.trackSegmentPartKey(sessionId, trackId, id, Number(part)), bytes);
    }
  }
  return { sessionId, trackId, ids };
}

function halves(bytes: Uint8Array): Record<number, Uint8Array> {
  const middle = Math.floor(bytes.length / 2);
  return { 0: bytes.slice(0, middle), 1: bytes.slice(middle) };
}

/** Stores a file where uploads go once every upload has a key of its own. */
async function upload(sessionId: string, trackId: string, segmentId: string, bytes: Uint8Array) {
  const key = `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/uploads/${randomUUID()}/recording.webm`;
  await m.s3.putObjectBytes(key, bytes);
  return key;
}

async function keys(sessionId: string): Promise<string[]> {
  const listed = await m.s3.s3.send(
    new ListObjectsV2Command({ Bucket: bucket(), Prefix: m.s3.sessionPrefix(sessionId) }),
  );
  return (listed.Contents ?? []).map((object) => object.Key!);
}

const segmentRow = (id: string) =>
  m.db.trackSegment.findUniqueOrThrow({
    where: { id },
    omit: { audioKey: false, audioOrigin: false },
  });
const trackRow = (id: string) =>
  m.db.track.findUniqueOrThrow({
    where: { id },
    select: {
      status: true, s3Key: true, durationMs: true, partial: true,
      audioRevision: true, publishedRevision: true,
    },
  });
async function published(trackId: string) {
  return m.s3.getObjectBytes((await trackRow(trackId)).s3Key);
}

function post(path: string, body: unknown, headers: Record<string, string>) {
  return new NextRequest(`http://localhost:3001${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function asHost() {
  return { cookie: `${m.auth.AUTH_COOKIES.host}=${await m.auth.issueHostSessionCookie()}` };
}

async function complete(body: Record<string, unknown>, headers?: Record<string, string>) {
  return m.completeUpload(post("/api/upload/complete", body, headers ?? (await asHost())));
}

/** Runs `meanwhile` once, just before the first storage request that matches. */
function before(
  matches: (command: unknown) => boolean,
  meanwhile: () => Promise<void>,
) {
  const send = m.s3.s3.send.bind(m.s3.s3) as (...args: unknown[]) => unknown;
  let pending = true;
  vi.spyOn(m.s3.s3, "send").mockImplementation((async (...args: unknown[]) => {
    if (pending && matches(args[0])) {
      pending = false;
      await meanwhile();
    }
    return send(...args);
  }) as never);
}

const readsWholeFile = (key: string) => (command: unknown) =>
  command instanceof GetObjectCommand &&
  command.input.Key === key &&
  !command.input.Range;

describe("a recorder's upload", () => {
  it("becomes the segment's recorded audio, with the figures measured from it", async () => {
    const { sessionId, trackId } = await seedTrack([{ bytes: high }]);

    const res = await complete({ sessionId, trackId, durationMs: 3000 });

    expect(res.status).toBe(200);
    const segment = await segmentRow(trackId);
    expect(segment).toMatchObject({
      status: "complete", durationMs: 3000, encoderFamily: "ffmpeg",
      audioKey: m.s3.trackRecordingKey(sessionId, trackId), audioOrigin: "recorder",
    });
    expect(Math.abs(segment.encodedMediaDurationMs! - 3000)).toBeLessThan(50);
    expect((await trackRow(trackId)).s3Key).toBe(segment.audioKey);
  });

  it("is found at a key of its own, the newest readable one first", async () => {
    const { sessionId, trackId } = await seedTrack([{ bytes: low }]);
    await upload(sessionId, trackId, trackId, low);
    // Storage dates have a resolution of one second.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const good = await upload(sessionId, trackId, trackId, high);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await upload(sessionId, trackId, trackId, damaged);

    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(200);

    expect(await trackRow(trackId)).toMatchObject({ status: "complete", s3Key: good });
  });

  it("is refused but kept when it cannot be read, and a later good one gets through", async () => {
    const { sessionId, trackId } = await seedTrack([{ bytes: damaged, chunks: halves(low) }]);
    const badKey = m.s3.trackRecordingKey(sessionId, trackId);

    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(409);

    expect(await segmentRow(trackId)).toMatchObject({ status: "recording", audioKey: null });
    expect((await trackRow(trackId)).status).not.toBe("complete");
    await expect(m.s3.getObjectBytes(badKey)).resolves.toEqual(damaged);
    // The chunks may be all there is, so they stay too.
    expect(await m.s3.listTrackChunkParts(sessionId, trackId)).toHaveLength(2);

    await upload(sessionId, trackId, trackId, high);
    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(200);
    await expect(published(trackId)).resolves.toEqual(high);
  });

  it("does not disturb a finished track of several segments when it cannot be read", async () => {
    const { sessionId, trackId, ids } = await seedTrack([
      { bytes: low },
      { chunks: halves(low) },
    ]);
    await complete({ sessionId, trackId, durationMs: 2000 });
    expect((await m.recovery.recoverTrack(trackId)).status).toBe("complete");
    const finished = await trackRow(trackId);
    await upload(sessionId, trackId, ids[1]!, damaged);
    const body = { sessionId, trackId, segmentId: ids[1], durationMs: 3000 };

    expect((await complete(body)).status).toBe(409);
    expect(await trackRow(trackId)).toEqual(finished);

    await upload(sessionId, trackId, ids[1]!, high);
    expect((await complete(body)).status).toBe(200);
    const now = await trackRow(trackId);
    expect(now).toMatchObject({ status: "complete", durationMs: 5000 });
    expect(now.s3Key).not.toBe(finished.s3Key);
    expect(await segmentRow(ids[1]!)).toMatchObject({ recoveredFromChunks: false });
  });

  it("can be completed by a retry when storage failed during the first check", async () => {
    const { sessionId, trackId } = await seedTrack([{ bytes: high }]);
    before(readsWholeFile(m.s3.trackRecordingKey(sessionId, trackId)), async () => {
      throw new Error("storage unavailable");
    });
    const body = { sessionId, trackId, durationMs: 3000 };

    expect((await complete(body)).status).toBe(500);
    expect(await segmentRow(trackId)).toMatchObject({ status: "recording", audioKey: null });

    expect((await complete(body)).status).toBe(200);
    const segment = await segmentRow(trackId);
    expect(segment).toMatchObject({ status: "complete", durationMs: 3000 });
    expect(Math.abs(segment.encodedMediaDurationMs! - 3000)).toBeLessThan(50);
  });

  it("is not applied to a track that was purged while it was checked", async () => {
    const { sessionId, trackId } = await seedTrack([{ bytes: high }]);
    before(readsWholeFile(m.s3.trackRecordingKey(sessionId, trackId)), async () => {
      await m.db.track.update({ where: { id: trackId }, data: { s3PurgedAt: new Date() } });
    });

    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(409);
    expect((await trackRow(trackId)).status).toBe("recording");
  });

  it("does not have its chunks deleted when no audio was stored for it", async () => {
    const { sessionId, trackId } = await seedTrack([{ chunks: halves(low) }]);

    expect((await complete({ sessionId, trackId })).status).toBe(200);

    expect((await trackRow(trackId)).status).toBe("failed");
    expect(await m.s3.listTrackChunkParts(sessionId, trackId)).toHaveLength(2);
  });
});

describe("recovery and /complete on one segment", () => {
  it("keeps an upload that was published while recovery stitched", async () => {
    // The last chunk never arrived, so the stitched version stops short.
    const { sessionId, trackId } = await seedTrack([{ chunks: { 0: halves(high)[0]!, 2: high.slice(-900) } }]);
    before(
      (command) => command instanceof PutObjectCommand,
      async () => {
        await m.s3.s3.send(new PutObjectCommand({
          Bucket: bucket(), Key: m.s3.trackRecordingKey(sessionId, trackId), Body: high,
        }));
        expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(200);
      },
    );

    const result = await m.recovery.recoverTrack(trackId);

    expect(result).toMatchObject({ status: "complete", partial: false });
    await expect(published(trackId)).resolves.toEqual(high);
    expect(await trackRow(trackId)).toMatchObject({ partial: false, durationMs: 3000 });
    expect(await segmentRow(trackId)).toMatchObject({
      recoveredFromChunks: false, audioOrigin: "recorder", durationMs: 3000,
    });
  });

  it("uses the upload even if recovery publishes the chunks while it is checked", async () => {
    const { sessionId, trackId } = await seedTrack([{ chunks: halves(low) }]);
    const key = await upload(sessionId, trackId, trackId, high);
    const stitched = `sessions/${sessionId}/tracks/${trackId}/segments/${trackId}/stitched/x.webm`;
    await m.s3.putObjectBytes(stitched, low);
    before(readsWholeFile(key), async () => {
      await m.db.trackSegment.update({
        where: { id: trackId },
        data: {
          status: "complete", completedAt: new Date(), recoveredFromChunks: true,
          audioKey: stitched, audioOrigin: "chunks",
        },
      });
      await m.db.track.update({
        where: { id: trackId }, data: { audioRevision: { increment: 1 } },
      });
      expect((await m.materializeTrack(trackId)).status).toBe("complete");
    });

    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(200);

    await expect(published(trackId)).resolves.toEqual(high);
    const segment = await segmentRow(trackId);
    expect(segment).toMatchObject({
      audioKey: key, audioOrigin: "recorder", recoveredFromChunks: false, durationMs: 3000,
    });
    expect(Math.abs(segment.encodedMediaDurationMs! - 3000)).toBeLessThan(50);
  });

  it("does not let another guest's request replace chunks that recovery published meanwhile", async () => {
    const { sessionId, trackId } = await seedTrack([{ bytes: high }], { participantId: "guest_owner" });
    before(readsWholeFile(m.s3.trackRecordingKey(sessionId, trackId)), async () => {
      await m.db.trackSegment.update({
        where: { id: trackId },
        data: {
          status: "complete", recoveredFromChunks: true,
          audioKey: "stitched", audioOrigin: "chunks",
        },
      });
    });
    const cookie = await m.auth.issueGuestSessionCookie(sessionId, "Other", "guest_other");

    const res = await complete(
      { sessionId, trackId, durationMs: 3000 },
      { cookie: `${cookie.cookieName}=${cookie.value}` },
    );

    expect(res.status).toBe(403);
    expect(await segmentRow(trackId)).toMatchObject({ audioKey: "stitched" });
  });
});

describe("recovery", () => {
  it("stores stitched chunks at a key of their own", async () => {
    const { sessionId, trackId } = await seedTrack([{ chunks: halves(low) }]);

    expect(await m.recovery.recoverTrack(trackId)).toMatchObject({
      outcome: "recovered_from_chunks", status: "complete",
    });

    const segment = await segmentRow(trackId);
    expect(segment.audioKey).toContain(`/segments/${trackId}/stitched/`);
    expect(segment).toMatchObject({ audioOrigin: "chunks", recoveredFromChunks: true });
    await expect(published(trackId)).resolves.toEqual(low);
    // The recorder's own upload key stays free for the recorder.
    expect(await keys(sessionId)).not.toContain(m.s3.trackRecordingKey(sessionId, trackId));
  });

  it("accepts a full recording that arrives at the old key after the rebuild", async () => {
    const { sessionId, trackId } = await seedTrack([{ chunks: halves(low) }]);
    await m.recovery.recoverTrack(trackId);
    // From a URL issued before the rebuild, which nothing blocks any more.
    await m.s3.putObjectBytes(m.s3.trackRecordingKey(sessionId, trackId), high);

    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(200);

    await expect(published(trackId)).resolves.toEqual(high);
    expect(await segmentRow(trackId)).toMatchObject({ recoveredFromChunks: false });
  });

  it("uses an upload its recorder never confirmed, before any chunks", async () => {
    const { sessionId, trackId } = await seedTrack([{ chunks: halves(low) }]);
    const key = await upload(sessionId, trackId, trackId, high);

    expect(await m.recovery.recoverTrack(trackId)).toMatchObject({
      outcome: "recovered_from_recording", partial: false,
    });

    expect((await trackRow(trackId)).s3Key).toBe(key);
    expect(await segmentRow(trackId)).toMatchObject({
      audioOrigin: "recorder", recoveredFromChunks: false,
    });
  });

  it("falls back to chunks when the upload cannot be read", async () => {
    const { sessionId, trackId } = await seedTrack([{ bytes: damaged, chunks: halves(low) }]);

    expect(await m.recovery.recoverTrack(trackId)).toMatchObject({
      outcome: "recovered_from_chunks",
    });

    await expect(published(trackId)).resolves.toEqual(low);
    await expect(
      m.s3.getObjectBytes(m.s3.trackRecordingKey(sessionId, trackId)),
    ).resolves.toEqual(damaged);
  });

  it("fails a track whose chunks cannot be played, keeps them, and still takes the recording", async () => {
    // Without the first chunk there is no header, so nothing can play the rest.
    const { sessionId, trackId } = await seedTrack([{ chunks: { 1: halves(low)[1]! } }]);

    expect(await m.recovery.recoverTrack(trackId)).toMatchObject({
      outcome: "failed_unreadable", status: "failed",
    });
    expect(await m.s3.listTrackChunkParts(sessionId, trackId)).toHaveLength(1);
    expect(await segmentRow(trackId)).toMatchObject({ status: "recording", audioKey: null });

    const link = await m.presignUpload(
      post("/api/upload/presign", { sessionId, trackId, partNumber: 9999 }, await asHost()),
    );
    expect(link.status).toBe(200);
    await m.s3.putObjectBytes(((await link.json()) as { key: string }).key, high);
    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(200);
    await expect(published(trackId)).resolves.toEqual(high);
  });

  it("publishes the older audio as partial when the newest chunks cannot be played", async () => {
    const { sessionId, trackId, ids } = await seedTrack([
      { bytes: low },
      { chunks: { 1: halves(high)[1]! } },
    ]);
    await complete({ sessionId, trackId, durationMs: 2000 });

    expect(await m.recovery.recoverTrack(trackId)).toMatchObject({
      outcome: "recovered_from_recording", partial: true, status: "complete",
    });
    await expect(published(trackId)).resolves.toEqual(low);
    expect(await segmentRow(ids[1]!)).toMatchObject({ status: "recording" });
  });

  it("leaves out an older attempt whose chunks cannot be played, and says so", async () => {
    const { sessionId, trackId, ids } = await seedTrack([
      { chunks: { 1: halves(low)[1]! } },
      { bytes: high },
    ]);
    await complete({ sessionId, trackId, segmentId: ids[1], durationMs: 3000 });

    const recovered = await m.recovery.recoverInterruptedTrackSegments(trackId, 1);

    expect(recovered).toEqual({ recoveredSegmentIds: [], partial: true });
    expect(await trackRow(trackId)).toMatchObject({ status: "complete", partial: true });
    expect(await m.s3.listTrackChunkParts(sessionId, trackId)).toHaveLength(1);
  });
});

describe("tracks recorded before their segments' audio was recorded", () => {
  const COMPLETED = { status: "complete", durationMs: 1000 };

  it("records the audio it finds when the track is built again", async () => {
    const { sessionId, trackId, ids } = await seedTrack([
      { bytes: low, data: COMPLETED },
      { bytes: high, data: { ...COMPLETED, recoveredFromChunks: true } },
    ]);

    expect((await m.materializeTrack(trackId)).status).toBe("complete");

    expect(await segmentRow(trackId)).toMatchObject({
      audioKey: m.s3.trackRecordingKey(sessionId, trackId), audioOrigin: "recorder",
    });
    expect(await segmentRow(ids[1]!)).toMatchObject({
      audioKey: m.s3.trackSegmentRecordingKey(sessionId, trackId, ids[1]!),
      audioOrigin: "chunks", recoveredFromChunks: true,
    });
  });

  it("does not silently leave out a later segment that cannot be read", async () => {
    const { trackId } = await seedTrack([
      { bytes: low, data: COMPLETED },
      { bytes: damaged, data: COMPLETED },
    ]);

    expect((await m.materializeTrack(trackId)).status).toBe("failed");
    expect((await trackRow(trackId)).status).toBe("failed");
  });

  it("never takes a joined track for the first segment's upload", async () => {
    const { sessionId, trackId, ids } = await seedTrack(
      [{ bytes: high }, { bytes: low, data: COMPLETED }],
      { oldKeyReused: true, status: "complete", audioRevision: 0 },
    );

    // Its recorder is told to keep its copy: the file there is not its upload.
    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(409);
    expect(await segmentRow(trackId)).toMatchObject({ status: "recording", audioKey: null });

    const own = await upload(sessionId, trackId, trackId, low);
    expect((await complete({ sessionId, trackId, durationMs: 2000 })).status).toBe(200);
    expect(await segmentRow(trackId)).toMatchObject({ audioKey: own });
    expect(ids).toHaveLength(2);
  });

  it("does not confirm a stitched file to the recorder as its own", async () => {
    const { sessionId, trackId } = await seedTrack(
      [{ bytes: low, data: { ...COMPLETED, recoveredFromChunks: true } }],
      { status: "complete", audioRevision: 0 },
    );

    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(409);
    await expect(published(trackId)).resolves.toEqual(low);
  });

  it("answers a repeated request for a finished track without reading its audio", async () => {
    const { sessionId, trackId } = await seedTrack(
      [{ bytes: damaged, data: COMPLETED }],
      { status: "complete", audioRevision: 0, durationMs: 1000 },
    );
    const read = vi.fn(async () => {});
    before(readsWholeFile(m.s3.trackRecordingKey(sessionId, trackId)), read);

    expect((await complete({ sessionId, trackId, durationMs: 1000 })).status).toBe(200);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("a recorder that comes back after its attempt was left out", () => {
  async function sendAgain(sessionId: string, trackId: string, segmentId: string, bytes: Uint8Array) {
    const link = await m.presignUpload(
      post("/api/upload/presign", { sessionId, trackId, segmentId, partNumber: 9999 }, await asHost()),
    );
    expect(link.status).toBe(200);
    await m.s3.putObjectBytes(((await link.json()) as { key: string }).key, bytes);
    return complete({ sessionId, trackId, segmentId, durationMs: 3000 });
  }

  it("can still deliver the newest attempt, whose chunks could not be played", async () => {
    const { sessionId, trackId, ids } = await seedTrack([
      { bytes: low },
      { chunks: { 1: halves(high)[1]! } },
    ]);
    await complete({ sessionId, trackId, durationMs: 2000 });
    expect(await m.recovery.recoverTrack(trackId)).toMatchObject({ status: "complete", partial: true });
    await m.db.session.update({
      where: { id: sessionId }, data: { status: "ready", finalizedAt: new Date() },
    });

    expect((await sendAgain(sessionId, trackId, ids[1]!, high)).status).toBe(200);

    expect(await trackRow(trackId)).toMatchObject({ status: "complete", durationMs: 5000, partial: false });
    // Ingest has to fetch the track again.
    expect(await m.db.track.findUniqueOrThrow({ where: { id: trackId } })).toMatchObject({
      replacedAfterFinalizeAt: expect.any(Date),
    });
  });

  it("can still deliver an older attempt while the newest one stays lost", async () => {
    const { sessionId, trackId, ids } = await seedTrack([
      { bytes: low },
      { chunks: { 1: halves(high)[1]! } },
      { chunks: { 1: halves(high)[1]! } },
    ]);
    await complete({ sessionId, trackId, durationMs: 2000 });
    expect(await m.recovery.recoverTrack(trackId)).toMatchObject({ status: "complete", partial: true });

    expect((await sendAgain(sessionId, trackId, ids[1]!, high)).status).toBe(200);

    const track = await trackRow(trackId);
    expect(track).toMatchObject({ status: "complete", durationMs: 5000, partial: true });
    expect(track.publishedRevision).toBe(track.audioRevision);
  });

  it("cannot be replaced by another guest", async () => {
    const { sessionId, trackId, ids } = await seedTrack(
      [{ bytes: low }, { chunks: { 1: halves(high)[1]! } }],
      { participantId: "guest_owner" },
    );
    await complete({ sessionId, trackId, durationMs: 2000 });
    await m.recovery.recoverTrack(trackId);
    const cookie = await m.auth.issueGuestSessionCookie(sessionId, "Other", "guest_other");

    const link = await m.presignUpload(
      post(
        "/api/upload/presign",
        { sessionId, trackId, segmentId: ids[1], partNumber: 9999 },
        { cookie: `${cookie.cookieName}=${cookie.value}` },
      ),
    );

    expect(link.status).toBe(403);
  });
});

describe("what the previous version left behind when it died", () => {
  // It marked a segment as rebuilt before it stored the stitched file.
  const MARKED = { recoveredFromChunks: true };

  it("does not take its stitched file for the recorder's after stitching again", async () => {
    const { sessionId, trackId } = await seedTrack([
      { bytes: low, chunks: halves(low), data: MARKED },
    ]);
    expect(await m.recovery.recoverTrack(trackId)).toMatchObject({ status: "complete" });

    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(409);

    expect(await segmentRow(trackId)).toMatchObject({ audioOrigin: "chunks" });
    expect(await m.s3.listTrackChunkParts(sessionId, trackId)).toHaveLength(2);
  });

  it("recovers from a full recording that nobody confirmed", async () => {
    const { sessionId, trackId } = await seedTrack([{ chunks: halves(low), data: MARKED }]);
    await m.s3.putObjectBytes(
      m.s3.trackSegmentFullRecordingKey(sessionId, trackId, trackId),
      high,
    );

    expect(await m.recovery.recoverTrack(trackId)).toMatchObject({
      outcome: "recovered_from_recording", status: "complete",
    });

    await expect(published(trackId)).resolves.toEqual(high);
    expect(await segmentRow(trackId)).toMatchObject({ recoveredFromChunks: false });
  });

  it("keeps the chunks of a completed segment whose file cannot be played", async () => {
    const { sessionId, trackId } = await seedTrack(
      [{ bytes: damaged, chunks: halves(low), data: { status: "complete", durationMs: 1000 } }],
      { status: "failed" },
    );

    await complete({ sessionId, trackId, durationMs: 1000 });

    expect(await m.s3.listTrackChunkParts(sessionId, trackId)).toHaveLength(2);
  });
});

describe("repeated requests", () => {
  it("publishes the full recording if the request that adopted it died before that", async () => {
    const { sessionId, trackId } = await seedTrack([{ chunks: halves(low) }]);
    await m.recovery.recoverTrack(trackId);
    const key = await upload(sessionId, trackId, trackId, high);
    const { adoptSegmentAudio } = await import("@/lib/segment-audio");
    before(readsWholeFile(key), async () => {
      await adoptSegmentAudio({
        sessionId, trackId, segmentId: trackId, key, origin: "recorder", mayReplaceChunks: true,
      });
    });

    expect((await complete({ sessionId, trackId, durationMs: 3000 })).status).toBe(200);

    await expect(published(trackId)).resolves.toEqual(high);
  });

  it("does not build a finished track of a stopped take again", async () => {
    const { sessionId, trackId, ids } = await seedTrack([{ bytes: low }, { bytes: high }]);
    const take = await m.db.recordingTake.create({
      data: { sessionId, startedAt: new Date(), stoppedAt: new Date(), status: "stopped" },
    });
    await m.db.track.update({ where: { id: trackId }, data: { takeId: take.id } });
    const body = { sessionId, trackId, segmentId: ids[1], durationMs: 3000 };
    expect((await complete(body)).status).toBe(200);
    const { s3Key } = await trackRow(trackId);

    expect((await complete(body)).status).toBe(200);

    expect((await trackRow(trackId)).s3Key).toBe(s3Key);
  });
});

it("keeps where a segment's audio is out of what browsers and ingest receive", async () => {
  const { sessionId, trackId } = await seedTrack([{ bytes: high }]);
  const responses = [
    await complete({ sessionId, trackId, durationMs: 3000 }),
    await m.sessions.getSession(sessionId),
    await m.sessions.getIngestSession(sessionId),
  ];
  for (const response of responses) {
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).not.toMatch(/audioKey|audioOrigin/);
  }
});
