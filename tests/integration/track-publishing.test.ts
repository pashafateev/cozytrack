import {
  CreateBucketCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpegStaticPath from "ffmpeg-static";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Issue #232: a build never writes over a file, and moves the track to its
// result only if the audio it was built from is still current.

type Modules = {
  auth: typeof import("@/lib/auth");
  completeUpload: typeof import("@/app/api/upload/complete/route").POST;
  presignUpload: typeof import("@/app/api/upload/presign/route").POST;
  finalizeSession: typeof import("@/app/api/sessions/[id]/finalize/route").POST;
  recoverOrphans: typeof import("@/app/api/admin/recover-orphaned-tracks/route").POST;
  db: typeof import("@/lib/db").db;
  recovery: typeof import("@/lib/recovery");
  materializeTrack: typeof import("@/lib/track-materialization").materializeTrack;
  sessions: typeof import("@/lib/sessions");
  s3: typeof import("@/lib/s3");
};

let m: Modules;
let low: Uint8Array;
let high: Uint8Array;
const cleanupSessions = new Set<string>();

function bucket(): string {
  const name = process.env.S3_BUCKET_NAME ?? "";
  if (!/(ci|test|local)/i.test(name)) {
    throw new Error(`Refusing to use non-test bucket: ${name}`);
  }
  return name;
}

async function makeWebm(frequency: number, seconds: number) {
  const dir = await mkdtemp(join(tmpdir(), "cozytrack-publishing-"));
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
    finalizeSession: (await import("@/app/api/sessions/[id]/finalize/route")).POST,
    recoverOrphans: (await import("@/app/api/admin/recover-orphaned-tracks/route")).POST,
    db: (await import("@/lib/db")).db,
    recovery: await import("@/lib/recovery"),
    materializeTrack: (await import("@/lib/track-materialization")).materializeTrack,
    sessions: await import("@/lib/sessions"),
    s3,
  };
  [low, high] = await Promise.all([makeWebm(440, 0.12), makeWebm(660, 0.3)]);
});

afterEach(async () => {
  for (const sessionId of cleanupSessions) {
    await m.db.track.deleteMany({ where: { sessionId } });
    await m.db.recordingTake.deleteMany({ where: { sessionId } });
    await m.db.session.deleteMany({ where: { id: sessionId } });
    await m.s3.deleteSessionObjects(sessionId);
  }
  cleanupSessions.clear();
});

const JUNK = new Uint8Array([1, 2, 3, 4]);

type SeedSegment = {
  bytes?: Uint8Array;
  status?: string;
  recoveredFromChunks?: boolean;
};

/** A track with its segments and files, none of it built yet. */
async function seedTrack(segments: SeedSegment[], track: Record<string, unknown> = {}) {
  const sessionId = `it-${randomUUID()}`;
  const trackId = `track-${randomUUID()}`;
  cleanupSessions.add(sessionId);
  await m.db.session.create({ data: { id: sessionId, name: "Publishing" } });
  await m.db.track.create({
    data: {
      id: trackId,
      sessionId,
      participantName: "Guest",
      s3Key: m.s3.trackRecordingKey(sessionId, trackId),
      status: "uploading",
      audioRevision: 1,
      ...track,
    },
  });
  const segmentIds: string[] = [];
  for (const [index, segment] of segments.entries()) {
    segmentIds.push(await addSegment(sessionId, trackId, index, segment));
  }
  return { sessionId, trackId, segmentIds };
}

async function addSegment(
  sessionId: string,
  trackId: string,
  index: number,
  { bytes, status = "complete", recoveredFromChunks = false }: SeedSegment,
) {
  const id = index === 0 ? trackId : `segment-${randomUUID()}`;
  await m.db.trackSegment.create({
    data: {
      id,
      trackId,
      segmentIndex: index,
      s3Prefix: m.s3.trackSegmentPrefix(sessionId, trackId, id),
      status,
      recoveredFromChunks,
      durationMs: status === "complete" ? 100 * (index + 1) : null,
    },
  });
  if (bytes) {
    await m.s3.putObjectBytes(m.s3.trackSegmentRecordingKey(sessionId, trackId, id), bytes);
  }
  return id;
}

async function track(trackId: string) {
  return m.db.track.findUniqueOrThrow({
    where: { id: trackId },
    select: {
      status: true, s3Key: true, durationMs: true, partial: true,
      audioRevision: true, publishedRevision: true, replacedAfterFinalizeAt: true,
    },
  });
}

async function published(trackId: string) {
  return m.s3.getObjectBytes((await track(trackId)).s3Key);
}

async function builds(sessionId: string, trackId: string) {
  const listed = await m.s3.s3.send(
    new ListObjectsV2Command({
      Bucket: bucket(),
      Prefix: `${m.s3.trackPrefix(sessionId, trackId)}builds/`,
    }),
  );
  return (listed.Contents ?? []).map((object) => object.Key!);
}

function post(path: string, body: unknown, headers: Record<string, string>) {
  return new NextRequest(`http://localhost:3001${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

async function asHost() {
  return {
    cookie: `${m.auth.AUTH_COOKIES.host}=${await m.auth.issueHostSessionCookie()}`,
  };
}

async function complete(body: Record<string, unknown>) {
  return m.completeUpload(post("/api/upload/complete", body, await asHost()));
}

async function startAgain(sessionId: string, trackId: string) {
  const res = await m.presignUpload(
    post(
      "/api/upload/presign",
      {
        sessionId, trackId, segmentId: `segment-${randomUUID()}`,
        partNumber: 0, participantName: "Guest",
      },
      await asHost(),
    ),
  );
  expect(res.status).toBe(200);
}

/** Runs `meanwhile` just before the next request reaches storage. */
function beforeNextStorageRequest(meanwhile: () => Promise<void>) {
  const send = m.s3.s3.send.bind(m.s3.s3) as (...args: unknown[]) => unknown;
  let pending = true;
  return vi.spyOn(m.s3.s3, "send").mockImplementation((async (...args: unknown[]) => {
    if (pending) {
      pending = false;
      await meanwhile();
    }
    return send(...args);
  }) as never);
}

async function finalize(sessionId: string) {
  return m.finalizeSession(post(`/api/sessions/${sessionId}/finalize`, {}, {}), {
    params: Promise.resolve({ id: sessionId }),
  });
}

/** Joins for real, running `meanwhile` once the first joined file is stored. */
function joinThen(meanwhile: () => Promise<void>) {
  let first = true;
  return async ({ outputKey }: { sourceKeys: string[]; outputKey: string }) => {
    await m.s3.putObjectBytes(outputKey, JUNK);
    if (first) {
      first = false;
      await meanwhile();
    }
  };
}

/** A finished two-segment track that then gets a third, not yet built, segment. */
async function trackOwedABuild({ buildable = true } = {}) {
  const seeded = await seedTrack([{ bytes: low }, { bytes: high }]);
  await m.materializeTrack(seeded.trackId);
  const before = await track(seeded.trackId);
  expect(before.status).toBe("complete");
  const thirdId = await addSegment(seeded.sessionId, seeded.trackId, 2, { bytes: high });
  if (!buildable) {
    // ffmpeg cannot join anything after a first file it cannot read.
    await m.s3.putObjectBytes(
      m.s3.trackSegmentRecordingKey(seeded.sessionId, seeded.trackId, seeded.trackId),
      JUNK,
    );
  }
  await m.db.track.update({
    where: { id: seeded.trackId },
    data: { audioRevision: { increment: 1 } },
  });
  return { ...seeded, thirdId, before };
}

describe("publishing a track", () => {
  it("joins segments into a new file and leaves every recorded file as it was", async () => {
    const { sessionId, trackId, segmentIds } = await seedTrack([{ bytes: low }, { bytes: high }]);

    expect((await m.materializeTrack(trackId)).status).toBe("complete");

    const now = await track(trackId);
    expect(now).toMatchObject({ status: "complete", durationMs: 300, publishedRevision: 1 });
    expect(await builds(sessionId, trackId)).toEqual([now.s3Key]);
    expect((await published(trackId)).byteLength).toBeGreaterThan(high.byteLength);
    for (const [index, bytes] of [low, high].entries()) {
      await expect(
        m.s3.getObjectBytes(
          m.s3.trackSegmentRecordingKey(sessionId, trackId, segmentIds[index]),
        ),
      ).resolves.toEqual(bytes);
    }
  });

  it("publishes a lone segment's own file without copying it", async () => {
    const { sessionId, trackId, segmentIds } = await seedTrack([
      { status: "failed" },
      { bytes: high },
    ]);

    await m.materializeTrack(trackId);

    expect(await track(trackId)).toMatchObject({
      status: "complete",
      s3Key: m.s3.trackSegmentRecordingKey(sessionId, trackId, segmentIds[1]),
    });
    await expect(
      m.s3.trackRecordingExists(sessionId, trackId),
    ).resolves.toBe(false);
  });

  it("keeps the newer audio when an older build finishes last", async () => {
    const { sessionId, trackId, segmentIds } = await seedTrack([
      { bytes: low },
      { bytes: low },
      { bytes: high, status: "uploading" },
    ]);
    let newer = "";

    const result = await m.materializeTrack(trackId, {
      allowIncompleteLatest: true,
      remuxSegments: joinThen(async () => {
        const res = await complete({
          sessionId, trackId, segmentId: segmentIds[2], durationMs: 300,
        });
        expect(res.status).toBe(200);
        newer = (await track(trackId)).s3Key;
      }),
    });

    expect(result).toMatchObject({ status: "complete", s3Key: newer });
    expect(await track(trackId)).toMatchObject({
      status: "complete", s3Key: newer, durationMs: 600,
    });
    // The outdated build's own file is gone; only the published one is left.
    expect(await builds(sessionId, trackId)).toEqual([newer]);
  });

  it("builds again when a segment completed meanwhile and nobody built it", async () => {
    const { trackId, segmentIds } = await seedTrack([
      { bytes: low },
      { bytes: low },
      { bytes: high, status: "uploading" },
    ]);
    const sources: string[][] = [];
    const join = joinThen(async () => {
      await m.db.$transaction([
        m.db.trackSegment.update({
          where: { id: segmentIds[2] },
          data: { status: "complete", durationMs: 300 },
        }),
        m.db.track.update({
          where: { id: trackId },
          data: { audioRevision: { increment: 1 } },
        }),
      ]);
    });

    const result = await m.materializeTrack(trackId, {
      allowIncompleteLatest: true,
      remuxSegments: async (input) => {
        sources.push(input.sourceKeys);
        await join(input);
      },
    });

    expect(result.status).toBe("complete");
    expect(sources.map((keys) => keys.length)).toEqual([2, 3]);
    expect(await track(trackId)).toMatchObject({ durationMs: 600, publishedRevision: 2 });
  });

  it("does not finish a track whose guest started recording again meanwhile", async () => {
    const { sessionId, trackId } = await seedTrack([{ bytes: low }, { bytes: high }]);

    const result = await m.materializeTrack(trackId, {
      allowIncompleteLatest: true,
      remuxSegments: joinThen(async () => {
        await startAgain(sessionId, trackId);
      }),
    });

    expect(result.status).toBe("superseded");
    expect((await track(trackId)).status).not.toBe("complete");
    expect(await builds(sessionId, trackId)).toEqual([]);
  });

  it("leaves a track open when its guest starts again while an owed build is picked up", async () => {
    const { sessionId, trackId, thirdId } = await trackOwedABuild();
    // Without figures, so the request measures the file before it builds.
    await m.db.trackSegment.update({ where: { id: thirdId }, data: { durationMs: null } });
    const spy = beforeNextStorageRequest(() => startAgain(sessionId, trackId));
    try {
      const res = await complete({ sessionId, trackId, segmentId: thirdId, durationMs: 300 });
      expect(res.status).toBe(200);
    } finally {
      spy.mockRestore();
    }

    expect((await track(trackId)).status).toBe("recording");
  });

  it("leaves a track open when its guest starts again while a full recording is applied", async () => {
    const { sessionId, trackId, segmentIds } = await seedTrack([
      { bytes: low, recoveredFromChunks: true },
      { bytes: high },
    ]);
    await m.materializeTrack(trackId);
    await m.s3.putObjectBytes(
      m.s3.trackSegmentFullRecordingKey(sessionId, trackId, segmentIds[0]),
      high,
    );
    const spy = beforeNextStorageRequest(() => startAgain(sessionId, trackId));
    try {
      // Not confirmed, so the recorder keeps its copy and tries again.
      expect((await complete({ sessionId, trackId, durationMs: 300 })).status).toBe(500);
    } finally {
      spy.mockRestore();
    }

    expect((await track(trackId)).status).toBe("recording");
  });

  it("does not revive a track that was purged during the build", async () => {
    const { sessionId, trackId } = await seedTrack([{ bytes: low }, { bytes: high }]);

    await m.materializeTrack(trackId, {
      remuxSegments: joinThen(async () => {
        await m.db.track.update({
          where: { id: trackId },
          data: { s3PurgedAt: new Date() },
        });
      }),
    });

    expect((await track(trackId)).status).toBe("uploading");
    expect(await builds(sessionId, trackId)).toEqual([]);
  });

  it("leaves the published audio untouched when a rebuild fails", async () => {
    const { trackId, before } = await trackOwedABuild({ buildable: false });
    const bytes = await published(trackId);

    const result = await m.materializeTrack(trackId);

    expect(result.status).toBe("failed");
    expect(await track(trackId)).toEqual({ ...before, audioRevision: 2 });
    await expect(published(trackId)).resolves.toEqual(bytes);
  });

  it("recovers a build whose process died after storing its file", async () => {
    const { sessionId, trackId, before } = await trackOwedABuild();
    let stored!: () => void;
    const fileStored = new Promise<void>((resolve) => { stored = resolve; });
    // Never returns, as when the server is stopped at that moment.
    void m.materializeTrack(trackId, {
      remuxSegments: async ({ outputKey }) => {
        await m.s3.putObjectBytes(outputKey, JUNK);
        stored();
        await new Promise(() => {});
      },
    });
    await fileStored;
    expect(await track(trackId)).toEqual({ ...before, audioRevision: 2 });

    expect((await finalize(sessionId)).status).toBe(200);

    const now = await track(trackId);
    expect(now).toMatchObject({ status: "complete", durationMs: 600, publishedRevision: 2 });
    expect((await published(trackId)).byteLength).toBeGreaterThan(
      low.byteLength + high.byteLength,
    );
  });

  it("finalizes with the audio it has when an owed build keeps failing", async () => {
    const { sessionId, trackId, before } = await trackOwedABuild({ buildable: false });

    const res = await finalize(sessionId);

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("ready");
    expect(await track(trackId)).toEqual({ ...before, audioRevision: 2 });
  });

  it("picks up an owed build when the recorder repeats its request", async () => {
    const { sessionId, trackId, thirdId } = await trackOwedABuild();

    const res = await complete({ sessionId, trackId, segmentId: thirdId, durationMs: 300 });

    expect(res.status).toBe(200);
    expect(await track(trackId)).toMatchObject({ durationMs: 600, publishedRevision: 2 });
  });

  it("picks up an owed build when the take is stopped, without failing on a bad one", async () => {
    for (const [buildable, revision] of [[true, 2], [false, 1]] as const) {
      const { sessionId, trackId } = await trackOwedABuild({ buildable });
      const take = await m.db.recordingTake.create({
        data: { sessionId, startedAt: new Date(), stoppedAt: new Date(), status: "stopped" },
      });
      await m.db.track.update({ where: { id: trackId }, data: { takeId: take.id } });

      await m.recovery.recoverStoppedTakeTracks(take.id);

      expect(await track(trackId)).toMatchObject({
        status: "complete", publishedRevision: revision,
      });
    }
  });

  it("picks up an owed build of a finalized session in the admin sweep, but not a purged one", async () => {
    const owed = await trackOwedABuild();
    const purged = await trackOwedABuild();
    await m.db.track.update({
      where: { id: purged.trackId },
      data: { s3PurgedAt: new Date() },
    });
    await m.db.$executeRaw`UPDATE "Track" SET "updatedAt" = now() - interval '1 day' WHERE id IN (${owed.trackId}, ${purged.trackId})`;
    const key = process.env.COZYTRACK_API_KEY;
    process.env.COZYTRACK_API_KEY = "integration-test-key";
    try {
      const res = await m.recoverOrphans(
        post("/api/admin/recover-orphaned-tracks", {}, { "x-api-key": "integration-test-key" }),
      );
      expect(res.status).toBe(200);
      const { results } = (await res.json()) as { results: Array<{ trackId: string }> };
      expect(results.map((result) => result.trackId)).toContain(owed.trackId);
      expect(results.map((result) => result.trackId)).not.toContain(purged.trackId);
    } finally {
      if (key === undefined) delete process.env.COZYTRACK_API_KEY;
      else process.env.COZYTRACK_API_KEY = key;
    }
    expect(await track(owed.trackId)).toMatchObject({ publishedRevision: 2 });
  });

  it("keeps a first segment whose audio exists only at its separate key", async () => {
    // Recovery stores an interrupted first segment there, and no longer gets a
    // joined track written to recording.webm that would hide the difference.
    const { sessionId, trackId } = await seedTrack([
      { recoveredFromChunks: true },
      { bytes: high },
    ]);
    await m.s3.putObjectBytes(
      m.s3.trackSegmentSourceRecordingKey(sessionId, trackId, trackId),
      low,
    );

    await m.materializeTrack(trackId, { skipMissingSegments: true });

    expect(await track(trackId)).toMatchObject({
      status: "complete", durationMs: 300, partial: false,
    });
  });

  it("still serves and rebuilds a track joined over recording.webm before this change", async () => {
    const { sessionId, trackId, segmentIds } = await seedTrack(
      [{ bytes: low }, { bytes: high, recoveredFromChunks: true }],
      { status: "complete", audioRevision: 0, durationMs: 300 },
    );
    // The first segment's upload was set aside, then the joined track took its key.
    await m.s3.putObjectBytes(
      m.s3.trackSegmentSourceRecordingKey(sessionId, trackId, trackId),
      low,
    );
    const joined = await makeWebm(550, 1);
    await m.s3.putObjectBytes(m.s3.trackRecordingKey(sessionId, trackId), joined);
    await expect(published(trackId)).resolves.toEqual(joined);
    expect((await m.recovery.recoverTrack(trackId)).outcome).toBe("already_complete");
    await m.s3.putObjectBytes(
      m.s3.trackSegmentFullRecordingKey(sessionId, trackId, segmentIds[1]),
      high,
    );

    const res = await complete({
      sessionId, trackId, segmentId: segmentIds[1], durationMs: 250,
    });

    expect(res.status).toBe(200);
    const now = await track(trackId);
    expect(now).toMatchObject({ status: "complete", durationMs: 350 });
    expect(await builds(sessionId, trackId)).toEqual([now.s3Key]);
    // Two short segments, not the one-second joined track plus another segment.
    expect((await published(trackId)).byteLength).toBeLessThan(joined.byteLength + low.byteLength);
    await expect(
      m.s3.getObjectBytes(m.s3.trackRecordingKey(sessionId, trackId)),
    ).resolves.toEqual(joined);
    await m.s3.deleteSessionObjects(sessionId);
    expect(await builds(sessionId, trackId)).toEqual([]);
  });

  it("keeps its bookkeeping out of what browsers and ingest receive", async () => {
    const { sessionId, trackId } = await seedTrack([{ bytes: low }]);
    const responses = [
      await complete({ sessionId, trackId, durationMs: 100 }),
      await m.sessions.getSession(sessionId),
      await m.sessions.getIngestSession(sessionId),
      await finalize(sessionId),
    ];
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(JSON.stringify(await response.json())).not.toMatch(
        /audioRevision|publishedRevision|oldKeyReused/,
      );
    }
  });
});
