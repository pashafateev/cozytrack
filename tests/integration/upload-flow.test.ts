import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  type S3Client,
} from "@aws-sdk/client-s3";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import ffmpegStaticPath from "ffmpeg-static";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";

type Modules = {
  auth: typeof import("@/lib/auth");
  completeUpload: typeof import("@/app/api/upload/complete/route").POST;
  db: typeof import("@/lib/db").db;
  finalizeSession: typeof import("@/app/api/sessions/[id]/finalize/route").POST;
  presignUpload: typeof import("@/app/api/upload/presign/route").POST;
  setRecordingState: typeof import("@/app/api/sessions/[id]/recording-state/route").POST;
  withSessionLock: typeof import("@/lib/session-lock").withSessionLock;
  recoverTrack: typeof import("@/lib/recovery").recoverTrack;
  s3: typeof import("@/lib/s3");
};

let modules: Modules;
const cleanupSessions = new Set<string>();
const execFileAsync = promisify(execFile);

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is required for integration tests`);
  }
  return value;
}

function assertSafeIntegrationEnv() {
  if (process.env.COZYTRACK_INTEGRATION_TEST !== "1") {
    throw new Error("Set COZYTRACK_INTEGRATION_TEST=1 to run integration tests");
  }

  const bucket = requiredEnv("S3_BUCKET_NAME");
  if (!/(ci|test|local)/i.test(bucket)) {
    throw new Error(`Refusing to use non-test bucket: ${bucket}`);
  }

  const databaseUrl = requiredEnv("DATABASE_URL");
  if (!/(localhost|127\.0\.0\.1)/.test(databaseUrl)) {
    throw new Error("Integration tests require a local throwaway DATABASE_URL");
  }
}

async function loadModules(): Promise<Modules> {
  const [
    auth,
    completeRoute,
    dbModule,
    finalizeRoute,
    presignRoute,
    recordingStateRoute,
    recovery,
    s3,
    sessionLock,
  ] = await Promise.all([
    import("@/lib/auth"),
    import("@/app/api/upload/complete/route"),
    import("@/lib/db"),
    import("@/app/api/sessions/[id]/finalize/route"),
    import("@/app/api/upload/presign/route"),
    import("@/app/api/sessions/[id]/recording-state/route"),
    import("@/lib/recovery"),
    import("@/lib/s3"),
    import("@/lib/session-lock"),
  ]);

  return {
    auth,
    completeUpload: completeRoute.POST,
    db: dbModule.db,
    finalizeSession: finalizeRoute.POST,
    presignUpload: presignRoute.POST,
    setRecordingState: recordingStateRoute.POST,
    withSessionLock: sessionLock.withSessionLock,
    recoverTrack: recovery.recoverTrack,
    s3,
  };
}

async function ensureBucket(s3: S3Client, bucket: string) {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    return;
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } })
      .$metadata?.httpStatusCode;
    if (status !== 404) throw error;
  }

  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
}

async function deletePrefix(s3: S3Client, bucket: string, prefix: string) {
  let continuationToken: string | undefined;

  do {
    const listed = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      }),
    );

    const objects = (listed.Contents ?? [])
      .map((object) => object.Key)
      .filter((key): key is string => Boolean(key))
      .map((Key) => ({ Key }));

    if (objects.length > 0) {
      await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: objects, Quiet: true },
        }),
      );
    }

    continuationToken = listed.IsTruncated
      ? listed.NextContinuationToken
      : undefined;
  } while (continuationToken);
}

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

function presignedPutHeaders(url: string): Record<string, string> {
  const signedHeaders = new URL(url).searchParams
    .get("X-Amz-SignedHeaders")
    ?.split(";");
  return {
    "content-type": "audio/webm",
    ...(signedHeaders?.includes("if-none-match")
      ? { "if-none-match": "*" }
      : {}),
  };
}

async function putPresignedBytesResponse(url: string, bytes: Uint8Array) {
  const body = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(body).set(bytes);
  return await fetch(url, {
    method: "PUT",
    headers: presignedPutHeaders(url),
    body: new Blob([body], { type: "audio/webm" }),
  });
}

async function putPresignedBytes(url: string, bytes: Uint8Array) {
  const response = await putPresignedBytesResponse(url, bytes);

  expect(response.ok).toBe(true);
}

async function makeTinyWebm(frequency: number, seconds = 0.12): Promise<Uint8Array> {
  const dir = await mkdtemp(join(tmpdir(), "cozytrack-webm-fixture-"));
  try {
    const output = join(dir, `${frequency}.webm`);
    await execFileAsync(
      process.env.FFMPEG_PATH ?? ffmpegStaticPath ?? "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${frequency}:duration=${seconds}`,
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "libopus",
        "-b:a",
        "32k",
        output,
      ],
    );
    return await readFile(output);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function createSession(name = "Integration test session"): Promise<string> {
  const sessionId = `it-${randomUUID()}`;
  cleanupSessions.add(sessionId);
  await modules.db.session.create({
    data: { id: sessionId, name },
  });
  return sessionId;
}

async function hostHeaders(): Promise<Record<string, string>> {
  const hostToken = await modules.auth.issueHostSessionCookie();
  return {
    cookie: `${modules.auth.AUTH_COOKIES.host}=${hostToken}`,
  };
}

async function startUpload(
  sessionId: string,
  trackId = `track-${randomUUID()}`,
): Promise<{ recordingToken: string; trackId: string; url: string }> {
  const start = await modules.presignUpload(
    postJson(
      "/api/upload/presign",
      {
        sessionId,
        trackId,
        partNumber: 0,
        participantName: "Integration Host",
        deviceLabel: "USB Integration Mic",
        deviceId: "integration-device",
        isBuiltInMic: false,
        sessionStartedAt: new Date("2026-01-01T00:00:00.000Z").toISOString(),
      },
      await hostHeaders(),
    ),
  );

  expect(start.status).toBe(200);
  const body = (await start.json()) as {
    recordingToken: string;
    url: string;
  };

  return { recordingToken: body.recordingToken, trackId, url: body.url };
}

beforeAll(async () => {
  assertSafeIntegrationEnv();
  modules = await loadModules();
  await ensureBucket(modules.s3.s3, requiredEnv("S3_BUCKET_NAME"));
});

afterEach(async () => {
  for (const sessionId of cleanupSessions) {
    await modules.db.track.deleteMany({ where: { sessionId } });
    await modules.db.recordingTakeParticipantStatus.deleteMany({
      where: { take: { sessionId } },
    });
    await modules.db.recordingTake.deleteMany({ where: { sessionId } });
    await modules.db.session.deleteMany({ where: { id: sessionId } });
    await deletePrefix(
      modules.s3.s3,
      requiredEnv("S3_BUCKET_NAME"),
      modules.s3.sessionPrefix(sessionId),
    );
  }
  cleanupSessions.clear();
});

describe("recording upload service integration", () => {
  it("serializes concurrent take and track starts against finalize across fresh sessions", async () => {
    const takeRaceSessions = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        createSession(`Take/finalize race ${index}`),
      ),
    );

    await Promise.all(
      takeRaceSessions.map(async (sessionId) => {
        const headers = await hostHeaders();
        const [start, finalize] = await Promise.all([
          modules.setRecordingState(
            postJson(
              `/api/sessions/${sessionId}/recording-state`,
              {
                active: true,
                sessionStartedAt: new Date().toISOString(),
              },
              headers,
            ),
            { params: Promise.resolve({ id: sessionId }) },
          ),
          modules.finalizeSession(
            postJson(`/api/sessions/${sessionId}/finalize`, {}),
            { params: Promise.resolve({ id: sessionId }) },
          ),
        ]);

        expect([start.status, finalize.status].sort()).toEqual([200, 409]);
        const [session, activeTake] = await Promise.all([
          modules.db.session.findUniqueOrThrow({ where: { id: sessionId } }),
          modules.db.recordingTake.findFirst({
            where: { sessionId, status: "recording" },
          }),
        ]);
        expect(session.status === "ready" && activeTake !== null).toBe(false);
        if (session.status === "ready") {
          expect(start.status).toBe(409);
          expect(activeTake).toBeNull();
        } else {
          expect(start.status).toBe(200);
          expect(finalize.status).toBe(409);
          expect(activeTake).not.toBeNull();
        }
      }),
    );

    const trackRaceSessions = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        createSession(`Track/finalize race ${index}`),
      ),
    );

    await Promise.all(
      trackRaceSessions.map(async (sessionId) => {
        const trackId = `track-${randomUUID()}`;
        const headers = await hostHeaders();
        const [start, finalize] = await Promise.all([
          modules.presignUpload(
            postJson(
              "/api/upload/presign",
              {
                sessionId,
                trackId,
                partNumber: 0,
                participantName: "Integration Host",
              },
              headers,
            ),
          ),
          modules.finalizeSession(
            postJson(`/api/sessions/${sessionId}/finalize`, {}),
            { params: Promise.resolve({ id: sessionId }) },
          ),
        ]);

        expect([start.status, finalize.status].sort()).toEqual([200, 409]);
        const [session, track] = await Promise.all([
          modules.db.session.findUniqueOrThrow({ where: { id: sessionId } }),
          modules.db.track.findUnique({ where: { id: trackId } }),
        ]);
        expect(session.status === "ready" && track !== null).toBe(false);
        if (session.status === "ready") {
          expect(start.status).toBe(409);
          expect(track).toBeNull();
        } else {
          expect(start.status).toBe(200);
          expect(finalize.status).toBe(409);
          expect(track).not.toBeNull();
        }
      }),
    );
  });

  it("rejects a new MinIO upload start after finalize but allows an existing track to finish", async () => {
    const sessionId = await createSession("Finalized upload recovery");
    const { recordingToken, trackId } = await startUpload(sessionId);
    await modules.db.session.update({
      where: { id: sessionId },
      data: { status: "ready", finalizedAt: new Date() },
    });

    const rejectedTrackId = `track-${randomUUID()}`;
    const rejected = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        {
          sessionId,
          trackId: rejectedTrackId,
          partNumber: 0,
          participantName: "Too Late",
        },
        await hostHeaders(),
      ),
    );
    expect(rejected.status).toBe(409);
    await expect(
      modules.db.track.findUnique({ where: { id: rejectedTrackId } }),
    ).resolves.toBeNull();

    const finalUpload = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId, partNumber: 9999 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );
    expect(finalUpload.status).toBe(200);
    const finalBody = (await finalUpload.json()) as { url: string };
    const originalRecording = await makeTinyWebm(880);
    await putPresignedBytes(finalBody.url, originalRecording);

    const complete = await modules.completeUpload(
      postJson(
        "/api/upload/complete",
        { sessionId, trackId, durationMs: 120 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );
    expect(complete.status).toBe(200);
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ status: "complete", durationMs: 120 });
    await expect(
      modules.db.session.findUnique({ where: { id: sessionId } }),
    ).resolves.toMatchObject({ status: "ready" });

    const overwrite = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId, partNumber: 9999 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );
    expect(overwrite.status).toBe(409);
    await expect(overwrite.json()).resolves.toMatchObject({
      error: expect.stringContaining("already complete"),
    });

    const heldUrlOverwrite = await putPresignedBytesResponse(
      finalBody.url,
      await makeTinyWebm(990),
    );
    expect(heldUrlOverwrite.status).toBe(412);

    const repeatedComplete = await modules.completeUpload(
      postJson(
        "/api/upload/complete",
        { sessionId, trackId, durationMs: 999 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );
    expect(repeatedComplete.status).toBe(200);
    await expect(
      modules.s3.getObjectBytes(
        modules.s3.trackRecordingKey(sessionId, trackId),
      ),
    ).resolves.toEqual(new Uint8Array(originalRecording));
  });

  // A recorder that keeps its audio on the device until the stop (the phone app
  // does this) has sent nothing yet when recovery looks for it.
  async function failWithNothingUploaded(sessionId: string) {
    const upload = await startUpload(sessionId);
    // Older than finalize's 30 s quiet window, like any take longer than that.
    await modules.db.trackSegment.update({
      where: { id: upload.trackId },
      data: { createdAt: new Date(Date.now() - 60_000) },
    });
    const finalized = await modules.finalizeSession(
      postJson(`/api/sessions/${sessionId}/finalize`, {}),
      { params: Promise.resolve({ id: sessionId }) },
    );
    expect(finalized.status).toBe(200);
    await expect(
      modules.db.track.findUnique({ where: { id: upload.trackId } }),
    ).resolves.toMatchObject({ status: "failed" });
    return upload;
  }

  async function presignFinal(
    sessionId: string,
    trackId: string,
    recordingToken: string,
  ) {
    return await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId, partNumber: 9999 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );
  }

  it("accepts the full recording after finalize gave up on a track with no uploaded audio", async () => {
    const sessionId = await createSession("Late full recording");
    const { recordingToken, trackId } = await failWithNothingUploaded(sessionId);

    const late = await presignFinal(sessionId, trackId, recordingToken);
    expect(late.status).toBe(200);
    const recording = await makeTinyWebm(550);
    await putPresignedBytes(((await late.json()) as { url: string }).url, recording);
    const complete = await modules.completeUpload(
      postJson(
        "/api/upload/complete",
        { sessionId, trackId, durationMs: 120 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );

    expect(complete.status).toBe(200);
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({
      status: "complete",
      durationMs: 120,
      partial: false,
    });
    await expect(
      modules.s3.getObjectBytes(modules.s3.trackRecordingKey(sessionId, trackId)),
    ).resolves.toEqual(new Uint8Array(recording));

    // Once accepted it is protected like any other completed recording.
    const overwrite = await presignFinal(sessionId, trackId, recordingToken);
    expect(overwrite.status).toBe(409);
  });

  it("refuses a late recording once the session's files were purged", async () => {
    const sessionId = await createSession("Purged late recording");
    const { recordingToken, trackId } = await failWithNothingUploaded(sessionId);
    await modules.db.track.update({
      where: { id: trackId },
      data: { s3PurgedAt: new Date() },
    });

    const late = await presignFinal(sessionId, trackId, recordingToken);

    expect(late.status).toBe(409);
  });

  it("refuses a final upload for a failed track whose segment already completed", async () => {
    const sessionId = await createSession("Completed segment, failed track");
    const { recordingToken, trackId } = await failWithNothingUploaded(sessionId);
    await modules.db.trackSegment.update({
      where: { id: trackId },
      data: { status: "complete", completedAt: new Date() },
    });

    const late = await presignFinal(sessionId, trackId, recordingToken);

    expect(late.status).toBe(409);
  });

  it("rejects a delayed initial presign after targeted recovery stops its take", async () => {
    const sessionId = await createSession("Stopped take presign guard");
    const headers = await hostHeaders();
    const started = await modules.setRecordingState(
      postJson(
        `/api/sessions/${sessionId}/recording-state`,
        {
          active: true,
          sessionStartedAt: new Date().toISOString(),
        },
        headers,
      ),
      { params: Promise.resolve({ id: sessionId }) },
    );
    expect(started.status).toBe(200);
    const startedBody = (await started.json()) as {
      take: { id: string };
    };

    const stopped = await modules.setRecordingState(
      postJson(
        `/api/sessions/${sessionId}/recording-state`,
        { active: false, takeId: startedBody.take.id },
        headers,
      ),
      { params: Promise.resolve({ id: sessionId }) },
    );
    expect(stopped.status).toBe(200);

    const delayedTrackId = `track-${randomUUID()}`;
    const delayed = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        {
          sessionId,
          trackId: delayedTrackId,
          partNumber: 0,
          participantName: "Delayed Participant",
          takeId: startedBody.take.id,
        },
        headers,
      ),
    );

    expect(delayed.status).toBe(409);
    await expect(delayed.json()).resolves.toMatchObject({
      error: expect.stringContaining("no longer active"),
    });
    await expect(
      modules.db.track.findUnique({ where: { id: delayedTrackId } }),
    ).resolves.toBeNull();
    await expect(
      modules.db.session.findUnique({ where: { id: sessionId } }),
    ).resolves.toMatchObject({ status: "recording" });
  });

  it("serializes targeted recovery stop behind an in-flight presign lock", async () => {
    const sessionId = await createSession("Targeted stop lock contract");
    const headers = await hostHeaders();
    const started = await modules.setRecordingState(
      postJson(
        `/api/sessions/${sessionId}/recording-state`,
        {
          active: true,
          sessionStartedAt: new Date().toISOString(),
        },
        headers,
      ),
      { params: Promise.resolve({ id: sessionId }) },
    );
    const startedBody = (await started.json()) as { take: { id: string } };

    let enterCriticalSection: () => void = () => {};
    const criticalSectionEntered = new Promise<void>((resolve) => {
      enterCriticalSection = resolve;
    });
    let releaseCriticalSection: () => void = () => {};
    const holdCriticalSection = new Promise<void>((resolve) => {
      releaseCriticalSection = resolve;
    });
    const presignCriticalSection = modules.withSessionLock(
      sessionId,
      async () => {
        enterCriticalSection();
        await holdCriticalSection;
      },
    );
    await criticalSectionEntered;

    let stopSettled = false;
    const stopPromise = modules
      .setRecordingState(
        postJson(
          `/api/sessions/${sessionId}/recording-state`,
          { active: false, takeId: startedBody.take.id },
          headers,
        ),
        { params: Promise.resolve({ id: sessionId }) },
      )
      .then((response) => {
        stopSettled = true;
        return response;
      });

    await new Promise((resolve) => setTimeout(resolve, 50));
    const stopSettledWhileLocked = stopSettled;
    releaseCriticalSection();
    await presignCriticalSection;
    const stopped = await stopPromise;

    expect(stopSettledWhileLocked).toBe(false);
    expect(stopped.status).toBe(200);
    await expect(
      modules.db.recordingTake.findUnique({
        where: { id: startedBody.take.id },
      }),
    ).resolves.toMatchObject({ status: "stopped" });
  });

  it("creates, stores, completes, and cleans up a recording through real Postgres and S3-compatible storage", async () => {
    const sessionId = await createSession();
    const trackId = `track-${randomUUID()}`;
    const sessionStartedAt = new Date("2026-01-01T00:00:00.000Z").toISOString();

    const start = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        {
          sessionId,
          trackId,
          partNumber: 0,
          participantName: "Integration Host",
          deviceLabel: "USB Integration Mic",
          deviceId: "integration-device",
          isBuiltInMic: false,
          sessionStartedAt,
        },
        await hostHeaders(),
      ),
    );

    expect(start.status).toBe(200);
    const startBody = (await start.json()) as {
      key: string;
      recordingToken: string;
      url: string;
    };
    expect(startBody.key).toBe(modules.s3.trackPartKey(sessionId, trackId, 0));
    expect(startBody.recordingToken).toEqual(expect.any(String));
    await putPresignedBytes(startBody.url, new Uint8Array([1, 2, 3]));

    const secondChunk = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId, partNumber: 1 },
        { "x-cozytrack-recording-token": startBody.recordingToken },
      ),
    );
    expect(secondChunk.status).toBe(200);
    const secondChunkBody = (await secondChunk.json()) as {
      key: string;
      url: string;
    };
    expect(secondChunkBody.key).toBe(
      modules.s3.trackPartKey(sessionId, trackId, 1),
    );
    await putPresignedBytes(secondChunkBody.url, new Uint8Array([4, 5, 6]));

    const finalUpload = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId, partNumber: 9999 },
        { "x-cozytrack-recording-token": startBody.recordingToken },
      ),
    );
    expect(finalUpload.status).toBe(200);
    const finalBody = (await finalUpload.json()) as { key: string; url: string };
    expect(finalBody.key).toBe(modules.s3.trackRecordingKey(sessionId, trackId));
    const recording = new Uint8Array(await makeTinyWebm(440));
    await putPresignedBytes(finalBody.url, recording);

    const complete = await modules.completeUpload(
      postJson(
        "/api/upload/complete",
        { sessionId, trackId, durationMs: 12_345 },
        { "x-cozytrack-recording-token": startBody.recordingToken },
      ),
    );
    expect(complete.status).toBe(200);

    const track = await modules.db.track.findUnique({ where: { id: trackId } });
    expect(track).toMatchObject({
      sessionId,
      participantName: "Integration Host",
      participantId: "host",
      s3Key: modules.s3.trackRecordingKey(sessionId, trackId),
      status: "complete",
      durationMs: 12_345,
      deviceLabel: "USB Integration Mic",
      deviceId: "integration-device",
      isBuiltInMic: false,
      partial: false,
    });
    expect(track?.sessionStartedAt?.toISOString()).toBe(sessionStartedAt);

    await expect(
      modules.s3.trackRecordingExists(sessionId, trackId),
    ).resolves.toBe(true);
    await expect(
      modules.s3.getObjectBytes(modules.s3.trackRecordingKey(sessionId, trackId)),
    ).resolves.toEqual(recording);
    await expect(modules.s3.listTrackChunkParts(sessionId, trackId)).resolves
      .toHaveLength(0);
  });

  it("materializes multiple completed segments through real ffmpeg remuxing", async () => {
    const sessionId = await createSession();
    const takeId = `take-${randomUUID()}`;
    await modules.db.recordingTake.create({
      data: {
        id: takeId,
        sessionId,
        startedAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    });

    const logicalTrackId = `track-${randomUUID()}`;
    const firstWebm = await makeTinyWebm(440);
    const secondWebm = await makeTinyWebm(660);

    const firstStart = await startUpload(sessionId, logicalTrackId);
    const firstFinalUpload = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId: logicalTrackId, partNumber: 9999 },
        { "x-cozytrack-recording-token": firstStart.recordingToken },
      ),
    );
    expect(firstFinalUpload.status).toBe(200);
    const firstFinalBody = (await firstFinalUpload.json()) as {
      key: string;
      url: string;
    };
    expect(firstFinalBody.key).toBe(
      modules.s3.trackRecordingKey(sessionId, logicalTrackId),
    );
    await putPresignedBytes(firstFinalBody.url, firstWebm);

    const firstComplete = await modules.completeUpload(
      postJson(
        "/api/upload/complete",
        { sessionId, trackId: logicalTrackId, durationMs: 120 },
        { "x-cozytrack-recording-token": firstStart.recordingToken },
      ),
    );
    expect(firstComplete.status).toBe(200);

    const secondSegmentId = `segment-${randomUUID()}`;
    const secondStart = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        {
          sessionId,
          trackId: logicalTrackId,
          segmentId: secondSegmentId,
          partNumber: 0,
          participantName: "Integration Host",
          deviceLabel: "USB Integration Mic",
          deviceId: "integration-device",
          isBuiltInMic: false,
          sessionStartedAt: new Date("2026-01-01T00:00:01.000Z").toISOString(),
        },
        await hostHeaders(),
      ),
    );
    expect(secondStart.status).toBe(200);
    const secondStartBody = (await secondStart.json()) as {
      recordingToken: string;
      segmentId: string;
      trackId: string;
    };
    expect(secondStartBody.trackId).toBe(logicalTrackId);
    expect(secondStartBody.segmentId).toBe(secondSegmentId);

    const secondFinalUpload = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        {
          sessionId,
          trackId: logicalTrackId,
          segmentId: secondSegmentId,
          partNumber: 9999,
        },
        { "x-cozytrack-recording-token": secondStartBody.recordingToken },
      ),
    );
    expect(secondFinalUpload.status).toBe(200);
    const secondFinalBody = (await secondFinalUpload.json()) as {
      key: string;
      url: string;
    };
    expect(secondFinalBody.key).toBe(
      modules.s3.trackSegmentRecordingKey(
        sessionId,
        logicalTrackId,
        secondSegmentId,
      ),
    );
    await putPresignedBytes(secondFinalBody.url, secondWebm);

    const secondComplete = await modules.completeUpload(
      postJson(
        "/api/upload/complete",
        {
          sessionId,
          trackId: logicalTrackId,
          segmentId: secondSegmentId,
          durationMs: 230,
        },
        { "x-cozytrack-recording-token": secondStartBody.recordingToken },
      ),
    );
    expect(secondComplete.status).toBe(200);

    const track = await modules.db.track.findUnique({
      where: { id: logicalTrackId },
    });
    expect(track).toMatchObject({
      sessionId,
      takeId,
      status: "complete",
      durationMs: 350,
      partial: false,
    });

    const finalBytes = await modules.s3.getObjectBytes(track!.s3Key);
    expect(finalBytes.byteLength).toBeGreaterThan(
      Math.max(firstWebm.byteLength, secondWebm.byteLength),
    );
    expect(finalBytes).not.toEqual(firstWebm);
    expect(finalBytes).not.toEqual(secondWebm);
  });

  it("rejects a recording token when presigning or completing a different track", async () => {
    const sessionId = await createSession();
    const { recordingToken } = await startUpload(sessionId);
    const otherTrackId = `track-${randomUUID()}`;

    const presign = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId: otherTrackId, partNumber: 1 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );
    expect(presign.status).toBe(401);

    const complete = await modules.completeUpload(
      postJson(
        "/api/upload/complete",
        { sessionId, trackId: otherTrackId, durationMs: 1000 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );
    expect(complete.status).toBe(401);
  });

  it("rejects completion when the track belongs to a different session", async () => {
    const owningSessionId = await createSession("Owning session");
    const otherSessionId = await createSession("Other session");
    const { trackId } = await startUpload(owningSessionId);

    const complete = await modules.completeUpload(
      postJson(
        "/api/upload/complete",
        { sessionId: otherSessionId, trackId, durationMs: 1000 },
        await hostHeaders(),
      ),
    );
    expect(complete.status).toBe(403);

    const track = await modules.db.track.findUnique({ where: { id: trackId } });
    expect(track?.status).toBe("recording");
  });

  it("keeps finalize blocked while a track is still actively uploading", async () => {
    const sessionId = await createSession();
    const { recordingToken, trackId, url } = await startUpload(sessionId);
    await putPresignedBytes(url, new Uint8Array([1, 2, 3]));

    const nextChunk = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId, partNumber: 1 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );
    expect(nextChunk.status).toBe(200);
    const nextChunkBody = (await nextChunk.json()) as { url: string };
    await putPresignedBytes(nextChunkBody.url, new Uint8Array([4, 5, 6]));

    const finalized = await modules.finalizeSession(
      postJson(`/api/sessions/${sessionId}/finalize`, {}),
      { params: Promise.resolve({ id: sessionId }) },
    );

    expect(finalized.status).toBe(409);
    const body = (await finalized.json()) as {
      pending: Array<{ trackId: string; participantName: string; status: string }>;
    };
    expect(body.pending).toEqual([
      {
        trackId,
        participantName: "Integration Host",
        status: "recording",
      },
    ]);
  });

  it("recovers a recording by stitching real contiguous chunks from S3-compatible storage", async () => {
    const sessionId = await createSession();
    const { recordingToken, trackId, url } = await startUpload(sessionId);
    const recording = new Uint8Array(await makeTinyWebm(440));
    await putPresignedBytes(url, recording.slice(0, 300));

    const secondChunk = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId, partNumber: 1 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );
    expect(secondChunk.status).toBe(200);
    const secondChunkBody = (await secondChunk.json()) as { url: string };
    await putPresignedBytes(secondChunkBody.url, recording.slice(300));

    const recovered = await modules.recoverTrack(trackId);

    expect(recovered).toMatchObject({
      outcome: "recovered_from_chunks",
      partial: false,
      status: "complete",
      chunkCount: 2,
      missingPartNumbers: [],
    });
    const track = await modules.db.track.findUniqueOrThrow({ where: { id: trackId } });
    expect(track.s3Key).toContain(`/segments/${trackId}/stitched/`);
    await expect(modules.s3.getObjectBytes(track.s3Key)).resolves.toEqual(recording);
    // The recorder's own upload still has its place.
    await expect(modules.s3.trackRecordingExists(sessionId, trackId)).resolves.toBe(false);
    await expect(modules.s3.listTrackChunkParts(sessionId, trackId)).resolves
      .toHaveLength(2);
  });

  it("marks recovered recordings partial when uploaded chunks have gaps", async () => {
    const sessionId = await createSession();
    const { recordingToken, trackId, url } = await startUpload(sessionId);
    const recording = new Uint8Array(await makeTinyWebm(440));
    await putPresignedBytes(url, recording.slice(0, 300));

    const thirdChunk = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId, partNumber: 2 },
        { "x-cozytrack-recording-token": recordingToken },
      ),
    );
    expect(thirdChunk.status).toBe(200);
    const thirdChunkBody = (await thirdChunk.json()) as { url: string };
    await putPresignedBytes(thirdChunkBody.url, recording.slice(300));

    const recovered = await modules.recoverTrack(trackId);

    expect(recovered).toMatchObject({
      outcome: "recovered_partial",
      partial: true,
      status: "complete",
      chunkCount: 2,
      missingPartNumbers: [1],
    });

    const track = await modules.db.track.findUniqueOrThrow({ where: { id: trackId } });
    expect(track.partial).toBe(true);
    expect(track.s3Key).toContain(`/segments/${trackId}/stitched/`);
    await expect(modules.s3.getObjectBytes(track.s3Key)).resolves.toEqual(recording);
    // The recorder's own upload still has its place.
    await expect(modules.s3.trackRecordingExists(sessionId, trackId)).resolves.toBe(false);
  });
});

// Issue #226: the guest went offline before the end of the take, so recovery
// rebuilt the segment from the chunk parts that arrived. The recorder's own
// full recording turns up afterwards.
describe("full recording arriving after a rebuild from chunks", () => {
  /** What arrived in chunk parts: less than the full recording. */
  let SHORT: Uint8Array;
  beforeAll(async () => {
    SHORT = new Uint8Array(await makeTinyWebm(330, 0.06));
  });

  function tokenHeader(recordingToken: string) {
    return { "x-cozytrack-recording-token": recordingToken };
  }

  async function presign(
    recordingToken: string,
    body: { sessionId: string; trackId: string; partNumber: number; segmentId?: string },
  ) {
    return modules.presignUpload(
      postJson("/api/upload/presign", body, tokenHeader(recordingToken)),
    );
  }

  async function complete(
    recordingToken: string,
    body: Record<string, unknown> & { sessionId: string; trackId: string },
  ) {
    return modules.completeUpload(
      postJson("/api/upload/complete", body, tokenHeader(recordingToken)),
    );
  }

  async function urlOf(response: Response): Promise<string> {
    expect(response.status).toBe(200);
    return ((await response.json()) as { url: string }).url;
  }

  /** Two chunk parts arrive, the recorder disappears, recovery stitches them. */
  async function rebuiltTrack(options: { secondPart?: number } = {}) {
    const sessionId = await createSession("Late full recording");
    const { recordingToken, trackId, url } = await startUpload(sessionId);
    await putPresignedBytes(url, SHORT.slice(0, 300));
    await putPresignedBytes(
      await urlOf(
        await presign(recordingToken, {
          sessionId,
          trackId,
          partNumber: options.secondPart ?? 1,
        }),
      ),
      SHORT.slice(300),
    );
    // Issued before the rebuild, used by a recorder that was slow or offline.
    const heldUrl = await urlOf(
      await presign(recordingToken, { sessionId, trackId, partNumber: 9999 }),
    );
    expect((await modules.recoverTrack(trackId)).status).toBe("complete");
    return { sessionId, trackId, recordingToken, heldUrl };
  }

  async function stored(sessionId: string, trackId: string) {
    const track = await modules.db.track.findUniqueOrThrow({
      where: { id: trackId, sessionId },
    });
    return modules.s3.getObjectBytes(track.s3Key);
  }

  async function sessionTrack(sessionId: string) {
    const { getSession } = await import("@/lib/sessions");
    const body = (await (await getSession(sessionId)).json()) as {
      tracks: Array<Record<string, unknown>>;
    };
    return body.tracks[0];
  }

  it("uses the full recording, keeps the rebuilt file, and then accepts nothing else", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();
    const { s3Key: rebuiltKey } = await modules.db.track.findUniqueOrThrow({
      where: { id: trackId },
    });
    const full = new Uint8Array(await makeTinyWebm(440));

    const url = await urlOf(
      await presign(recordingToken, { sessionId, trackId, partNumber: 9999 }),
    );
    await putPresignedBytes(url, full);
    const res = await complete(recordingToken, { sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
    await expect(modules.s3.getObjectBytes(rebuiltKey)).resolves.toEqual(SHORT);
    const track = await modules.db.track.findUniqueOrThrow({
      where: { id: trackId },
      include: { segments: true },
    });
    expect(track).toMatchObject({
      status: "complete",
      durationMs: 120,
      partial: false,
      replacedAfterFinalizeAt: null,
    });
    expect(track.segments[0]).toMatchObject({
      status: "complete",
      recoveredFromChunks: false,
      durationMs: 120,
      encoderFamily: "ffmpeg",
    });
    expect(track.segments[0].encodedMediaDurationMs).toBeGreaterThan(0);

    // The recorder's own recording is now final.
    const again = await presign(recordingToken, { sessionId, trackId, partNumber: 9999 });
    expect(again.status).toBe(409);
    expect((await putPresignedBytesResponse(url, SHORT)).status).toBe(412);
    expect(
      (await complete(recordingToken, { sessionId, trackId, durationMs: 999 })).status,
    ).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ durationMs: 120 });
  });

  it("records when the track changed after the session was finalized", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();
    const finalizedAt = new Date();
    await modules.db.session.update({
      where: { id: sessionId },
      data: { status: "ready", finalizedAt },
    });
    const full = new Uint8Array(await makeTinyWebm(440));

    await putPresignedBytes(
      await urlOf(
        await presign(recordingToken, { sessionId, trackId, partNumber: 9999 }),
      ),
      full,
    );
    const res = await complete(recordingToken, { sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
    const { getIngestSession } = await import("@/lib/sessions");
    const ingest = (await (await getIngestSession(sessionId)).json()) as {
      status: string;
      tracks: Array<Record<string, unknown>>;
    };
    expect(ingest.status).toBe("ready");
    expect(ingest.tracks[0]).toMatchObject({
      status: "complete",
      durationMs: 120,
      rebuiltFromChunks: false,
    });
    expect(
      Date.parse(ingest.tracks[0].replacedAfterFinalizeAt as string),
    ).toBeGreaterThanOrEqual(finalizedAt.getTime());
  });

  it("accepts an upload to a URL that was issued before the rebuild", async () => {
    const { sessionId, trackId, recordingToken, heldUrl } = await rebuiltTrack();
    const full = new Uint8Array(await makeTinyWebm(440));

    // The rebuilt file has a key of its own, so it is not in the way.
    await putPresignedBytes(heldUrl, full);
    const res = await complete(recordingToken, { sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
    await expect(sessionTrack(sessionId)).resolves.toMatchObject({
      rebuiltFromChunks: false,
    });
  });

  it("clears the partial marker once the gap has been filled", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack({ secondPart: 2 });
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ partial: true });

    await putPresignedBytes(
      await urlOf(
        await presign(recordingToken, { sessionId, trackId, partNumber: 9999 }),
      ),
      await makeTinyWebm(440),
    );
    await complete(recordingToken, { sessionId, trackId, durationMs: 120 });

    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ partial: false });
  });

  it("rebuilds a track with several segments from the full recording", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();
    const second = new Uint8Array(await makeTinyWebm(660));
    await addSecondSegment(sessionId, trackId, second);
    const full = new Uint8Array(await makeTinyWebm(440));

    await putPresignedBytes(
      await urlOf(
        await presign(recordingToken, { sessionId, trackId, partNumber: 9999 }),
      ),
      full,
    );
    const res = await complete(recordingToken, { sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(200);
    expect((await stored(sessionId, trackId)).byteLength).toBeGreaterThan(
      Math.max(full.byteLength, second.byteLength),
    );
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ status: "complete", durationMs: 320 });
  });

  /** Adds a second completed segment, with or without a stored file. */
  async function addSecondSegment(
    sessionId: string,
    trackId: string,
    bytes?: Uint8Array,
  ) {
    const segmentId = `segment-${randomUUID()}`;
    await modules.db.trackSegment.create({
      data: {
        id: segmentId,
        trackId,
        segmentIndex: 1,
        s3Prefix: modules.s3.trackSegmentPrefix(sessionId, trackId, segmentId),
        status: "complete",
        durationMs: 200,
      },
    });
    if (bytes) {
      await modules.s3.putObjectBytes(
        modules.s3.trackSegmentRecordingKey(sessionId, trackId, segmentId),
        bytes,
      );
    }
  }

  it("keeps the track usable and unconfirmed when the late file cannot be played", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();
    await addSecondSegment(sessionId, trackId, new Uint8Array(await makeTinyWebm(660)));
    // Starts like a WebM file, but holds no audio.
    await putPresignedBytes(
      await urlOf(
        await presign(recordingToken, { sessionId, trackId, partNumber: 9999 }),
      ),
      new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 9]),
    );

    const failed = await complete(recordingToken, { sessionId, trackId, durationMs: 120 });

    expect(failed.status).toBe(409);
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ status: "complete" });
    await expect(stored(sessionId, trackId)).resolves.toEqual(SHORT);
    await expect(sessionTrack(sessionId)).resolves.toMatchObject({
      rebuiltFromChunks: true,
    });

    // The unusable file is out of the way, so the retry's upload gets through.
    await putPresignedBytes(
      await urlOf(
        await presign(recordingToken, { sessionId, trackId, partNumber: 9999 }),
      ),
      await makeTinyWebm(440),
    );
    expect(
      (await complete(recordingToken, { sessionId, trackId, durationMs: 120 })).status,
    ).toBe(200);
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ status: "complete", durationMs: 320 });
  });

  it("stays partial while another segment has no stored audio", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();
    await addSecondSegment(sessionId, trackId);
    await putPresignedBytes(
      await urlOf(
        await presign(recordingToken, { sessionId, trackId, partNumber: 9999 }),
      ),
      await makeTinyWebm(440),
    );

    expect(
      (await complete(recordingToken, { sessionId, trackId, durationMs: 120 })).status,
    ).toBe(200);

    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ status: "complete", durationMs: 120, partial: true });
  });

  it("does not accept a full recording once the session's files are purged", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();
    await modules.db.track.update({
      where: { id: trackId },
      data: { s3PurgedAt: new Date() },
    });

    const res = await presign(recordingToken, { sessionId, trackId, partNumber: 9999 });

    expect(res.status).toBe(409);
  });

  it("reports a rebuilt track as rebuilt until the full recording arrives", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();
    await expect(sessionTrack(sessionId)).resolves.toMatchObject({
      status: "complete",
      partial: false,
      rebuiltFromChunks: true,
    });

    await putPresignedBytes(
      await urlOf(
        await presign(recordingToken, { sessionId, trackId, partNumber: 9999 }),
      ),
      await makeTinyWebm(440),
    );
    await complete(recordingToken, { sessionId, trackId, durationMs: 120 });

    await expect(sessionTrack(sessionId)).resolves.toMatchObject({
      rebuiltFromChunks: false,
    });
  });

  /** A second segment that was rebuilt too, with its full recording uploaded. */
  async function addRebuiltSecondSegment(sessionId: string, trackId: string) {
    await addSecondSegment(sessionId, trackId, SHORT);
    const segment = await modules.db.trackSegment.update({
      where: { trackId_segmentIndex: { trackId, segmentIndex: 1 } },
      data: { recoveredFromChunks: true },
    });
    await modules.s3.putObjectBytes(
      modules.s3.trackSegmentFullRecordingKey(sessionId, trackId, segment.id),
      new Uint8Array(await makeTinyWebm(660)),
    );
    return segment.id;
  }

  async function completeAsHost(body: Record<string, unknown>) {
    return modules.completeUpload(
      postJson("/api/upload/complete", body, await hostHeaders()),
    );
  }

  it("does not let an older rebuild overwrite a full recording that arrived meanwhile", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    const secondId = await addRebuiltSecondSegment(sessionId, trackId);
    const { materializeTrack } = await import("@/lib/track-materialization");
    const sources: string[][] = [];

    const result = await materializeTrack(trackId, {
      remuxSegments: async ({ sourceKeys, outputKey }) => {
        sources.push(sourceKeys);
        if (sources.length === 1) {
          // The second segment's full recording is received and applied while
          // this older rebuild, which read its segments before, still runs.
          const res = await completeAsHost({
            sessionId,
            trackId,
            segmentId: secondId,
            durationMs: 300,
          });
          expect(res.status).toBe(200);
        }
        await modules.s3.putObjectBytes(
          outputKey,
          new Uint8Array([sources.length]),
        );
      },
    });

    expect(result.status).toBe("complete");
    // The completion published its own build, so the older one gives way to it.
    expect(sources).toHaveLength(1);
    expect((await stored(sessionId, trackId)).byteLength).toBeGreaterThan(
      (await makeTinyWebm(660)).byteLength,
    );
    await expect(
      modules.db.trackSegment.findUnique({ where: { id: secondId } }),
    ).resolves.toMatchObject({ recoveredFromChunks: false });
  });

  it("stays retryable when rebuilding an unfinished partial track fails", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    const secondId = await addRebuiltSecondSegment(sessionId, trackId);
    const take = await modules.db.recordingTake.create({
      data: {
        sessionId,
        startedAt: new Date(),
        stoppedAt: new Date(),
        status: "stopped",
      },
    });
    await modules.db.track.update({
      where: { id: trackId },
      data: { status: "failed", partial: true, takeId: take.id },
    });

    // The first segment's file was damaged after it was checked, so joining fails.
    const { audioKey } = await modules.db.trackSegment.findUniqueOrThrow({
      where: { id: trackId },
      select: { audioKey: true },
    });
    await modules.s3.putObjectBytes(audioKey!, new Uint8Array([1, 2, 3, 4]));
    const res = await completeAsHost({
      sessionId,
      trackId,
      segmentId: secondId,
      durationMs: 300,
    });

    expect(res.status).toBe(500);
    await expect(
      modules.db.trackSegment.findUnique({ where: { id: secondId } }),
    ).resolves.toMatchObject({ recoveredFromChunks: true });
  });

  it("stays retryable when recording the change after finalize fails", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    await modules.db.session.update({
      where: { id: sessionId },
      data: { status: "ready", finalizedAt: new Date() },
    });
    await modules.s3.putObjectBytes(
      modules.s3.trackSegmentFullRecordingKey(sessionId, trackId, trackId),
      new Uint8Array(await makeTinyWebm(440)),
    );
    const body = { sessionId, trackId, durationMs: 120 };

    await modules.db.$executeRawUnsafe(
      `ALTER TABLE "Track" ADD CONSTRAINT "test_reject_replaced" CHECK (id <> '${trackId}' OR "replacedAfterFinalizeAt" IS NULL)`,
    );
    try {
      expect((await completeAsHost(body)).status).toBe(500);
    } finally {
      await modules.db.$executeRawUnsafe(
        `ALTER TABLE "Track" DROP CONSTRAINT "test_reject_replaced"`,
      );
    }
    await expect(
      modules.db.trackSegment.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ recoveredFromChunks: true });

    expect((await completeAsHost(body)).status).toBe(200);
    const track = await modules.db.track.findUniqueOrThrow({
      where: { id: trackId },
    });
    expect(track.replacedAfterFinalizeAt).not.toBeNull();
  });

  it("keeps figures an earlier attempt reported when a retry leaves them out", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    const captureStats = {
      captureWallDurationMs: 118,
      recorderUserAgent: "Integration Browser",
    };
    const refused = await completeAsHost({
      sessionId,
      trackId,
      durationMs: 120,
      captureStats,
    });
    expect(refused.status).toBe(409);

    await modules.s3.putObjectBytes(
      modules.s3.trackSegmentFullRecordingKey(sessionId, trackId, trackId),
      new Uint8Array(await makeTinyWebm(440)),
    );
    expect((await completeAsHost({ sessionId, trackId })).status).toBe(200);

    await expect(
      modules.db.track.findUnique({
        where: { id: trackId },
        include: { segments: true },
      }),
    ).resolves.toMatchObject({
      durationMs: 120,
      segments: [{ durationMs: 120, ...captureStats }],
    });
  });

  it("keeps the first attempt's figures when a retry follows a failed rebuild", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    await modules.s3.putObjectBytes(
      modules.s3.trackSegmentFullRecordingKey(sessionId, trackId, trackId),
      new Uint8Array(await makeTinyWebm(440)),
    );
    // Left by an attempt that received the recording but could not rebuild.
    await modules.db.trackSegment.update({
      where: { id: trackId },
      data: {
        fullRecordingReceivedAt: new Date(),
        durationMs: 120,
        driftPpm: 42,
      },
    });

    expect((await completeAsHost({ sessionId, trackId })).status).toBe(200);

    await expect(
      modules.db.trackSegment.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ durationMs: 120, driftPpm: 42 });
  });

  async function guestHeaders(sessionId: string, participantId: string) {
    const { cookieName, value } = await modules.auth.issueGuestSessionCookie(
      sessionId,
      "Integration Guest",
      participantId,
    );
    return { cookie: `${cookieName}=${value}` };
  }

  it("lets only the guest who recorded a track replace its rebuilt file", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    await modules.db.track.update({
      where: { id: trackId },
      data: { participantId: "guest_owner" },
    });
    const owner = await guestHeaders(sessionId, "guest_owner");
    const other = await guestHeaders(sessionId, "guest_other");
    const full = new Uint8Array(await makeTinyWebm(440));
    const presignAs = (headers: Record<string, string>) =>
      modules.presignUpload(
        postJson(
          "/api/upload/presign",
          { sessionId, trackId, partNumber: 9999 },
          headers,
        ),
      );
    const completeAs = (headers: Record<string, string>) =>
      modules.completeUpload(
        postJson(
          "/api/upload/complete",
          { sessionId, trackId, durationMs: 120 },
          headers,
        ),
      );

    expect((await presignAs(other)).status).toBe(403);

    await putPresignedBytes(await urlOf(await presignAs(owner)), full);
    expect((await completeAs(other)).status).toBe(403);
    await expect(stored(sessionId, trackId)).resolves.toEqual(SHORT);

    expect((await completeAs(owner)).status).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
  });

  it("accepts the recording's own upload token from a guest who rejoined under a new id", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();
    const headers = {
      ...(await guestHeaders(sessionId, "guest_rejoined")),
      ...tokenHeader(recordingToken),
    };

    const res = await modules.presignUpload(
      postJson("/api/upload/presign", { sessionId, trackId, partNumber: 9999 }, headers),
    );

    expect(res.status).toBe(200);
  });

  it("does not issue a guest an upload token for somebody else's track", async () => {
    const { sessionId, trackId } = await rebuiltTrack();

    const res = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId, partNumber: 0, participantName: "Integration Guest" },
        await guestHeaders(sessionId, "guest_other"),
      ),
    );

    expect(res.status).toBe(403);
  });

  it.each(["header", "tail"])("keeps the rebuilt audio when the late file lacks its %s", async (missing) => {
    const sessionId = await createSession();
    const { recordingToken, trackId, url } = await startUpload(sessionId);
    const full = new Uint8Array(await makeTinyWebm(440, 1));
    const rebuilt = full.slice(0, full.length - 50);
    await putPresignedBytes(url, rebuilt);
    expect((await modules.recoverTrack(trackId)).status).toBe("complete");
    await modules.db.session.update({
      where: { id: sessionId },
      data: { status: "ready", finalizedAt: new Date() },
    });

    const request = { sessionId, trackId, partNumber: 9999 };
    const bad = missing === "header" ? full.slice(4) : rebuilt.slice(0, -100);
    await putPresignedBytes(await urlOf(await presign(recordingToken, request)), bad);
    const body = { sessionId, trackId, durationMs: 120 };
    expect((await complete(recordingToken, body)).status).toBe(409);
    await expect(stored(sessionId, trackId)).resolves.toEqual(rebuilt);
    await expect(sessionTrack(sessionId)).resolves.toMatchObject({
      rebuiltFromChunks: true,
      replacedAfterFinalizeAt: null,
    });

    const listed = await modules.s3.s3.send(new ListObjectsV2Command({
      Bucket: requiredEnv("S3_BUCKET_NAME"),
      Prefix: `sessions/${sessionId}/tracks/${trackId}/segments/${trackId}/rejected-`,
    }));
    expect(listed.Contents).toHaveLength(1);
    await expect(modules.s3.getObjectBytes(listed.Contents![0].Key!)).resolves.toEqual(bad);

    // A fresh recorder PUT must work without an administrator replacing the object.
    await putPresignedBytes(await urlOf(await presign(recordingToken, request)), full);
    expect((await complete(recordingToken, body)).status).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
  });

  it("refuses an empty full recording and lets the recorder try again", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();
    const body = { sessionId, trackId, partNumber: 9999 };
    await putPresignedBytes(
      await urlOf(await presign(recordingToken, body)),
      new Uint8Array(),
    );

    expect(
      (await complete(recordingToken, { sessionId, trackId, durationMs: 120 })).status,
    ).toBe(409);
    await expect(stored(sessionId, trackId)).resolves.toEqual(SHORT);
    await expect(sessionTrack(sessionId)).resolves.toMatchObject({
      status: "complete",
      rebuiltFromChunks: true,
    });

    const full = new Uint8Array(await makeTinyWebm(440));
    await putPresignedBytes(await urlOf(await presign(recordingToken, body)), full);
    expect(
      (await complete(recordingToken, { sessionId, trackId, durationMs: 120 })).status,
    ).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
  });

  it("clears the partial marker when two segments' full recordings arrive at once", async () => {
    const { sessionId, trackId } = await rebuiltTrack({ secondPart: 2 });
    const secondId = await addRebuiltSecondSegment(sessionId, trackId);
    await storeFullRecording(sessionId, trackId);

    const responses = await Promise.all(
      [trackId, secondId].map((segmentId) =>
        completeAsHost({ sessionId, trackId, segmentId, durationMs: 120 }),
      ),
    );

    expect(responses.map((res) => res.status)).toEqual([200, 200]);
    await expect(
      modules.db.trackSegment.count({
        where: { trackId, recoveredFromChunks: true },
      }),
    ).resolves.toBe(0);
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ partial: false });
  });

  /** Puts a full recording at its own key, as a finished upload leaves it. */
  async function storeFullRecording(sessionId: string, trackId: string) {
    const full = new Uint8Array(await makeTinyWebm(440));
    await modules.s3.putObjectBytes(
      modules.s3.trackSegmentFullRecordingKey(sessionId, trackId, trackId),
      full,
    );
    return full;
  }

  it("changes no other track when a full recording arrives", async () => {
    const { sessionId, trackId } = await rebuiltTrack({ secondPart: 2 });
    const other = await rebuiltTrack({ secondPart: 2 });
    // Has its own full recording already, and is partial for another reason.
    await modules.db.trackSegment.update({
      where: { id: other.trackId },
      data: { recoveredFromChunks: false, fullRecordingReceivedAt: new Date() },
    });
    await modules.db.session.updateMany({
      where: { id: { in: [sessionId, other.sessionId] } },
      data: { status: "ready", finalizedAt: new Date() },
    });
    await storeFullRecording(sessionId, trackId);

    const res = await completeAsHost({ sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(200);
    await expect(
      modules.db.track.findUnique({ where: { id: other.trackId } }),
    ).resolves.toMatchObject({ partial: true, replacedAfterFinalizeAt: null });
  });

  it("stays partial while another segment is still a rebuild", async () => {
    const { sessionId, trackId } = await rebuiltTrack({ secondPart: 2 });
    const secondId = await addRebuiltSecondSegment(sessionId, trackId);
    await modules.s3.putObjectBytes(
      modules.s3.trackSegmentRecordingKey(sessionId, trackId, secondId),
      new Uint8Array(await makeTinyWebm(660)),
    );
    await storeFullRecording(sessionId, trackId);

    const res = await completeAsHost({ sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(200);
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ partial: true });
  });

  it("accepts only the full recording after a rebuild, not more chunks", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();

    const res = await presign(recordingToken, { sessionId, trackId, partNumber: 3 });

    expect(res.status).toBe(409);
  });

  it("does not complete a full recording once the session's files are purged", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    await storeFullRecording(sessionId, trackId);
    await modules.db.track.update({
      where: { id: trackId },
      data: { s3PurgedAt: new Date() },
    });

    const res = await completeAsHost({ sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(409);
  });

  it("stores the drift figures reported with the full recording", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    await storeFullRecording(sessionId, trackId);
    const captureStats = {
      captureWallDurationMs: 118,
      driftPpm: 42,
      driftStdErrPpm: 1,
      driftSampleCount: 100,
      driftSpanMs: 60_000,
      driftEndpointPpm: 41,
      recorderUserAgent: "Integration Browser",
    };

    const res = await completeAsHost({
      sessionId,
      trackId,
      durationMs: 120,
      captureStats,
    });

    expect(res.status).toBe(200);
    await expect(
      modules.db.trackSegment.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject(captureStats);
  });

  it("is not held back by a newer segment that never delivered audio", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    await addSecondSegment(sessionId, trackId);
    await modules.db.trackSegment.update({
      where: { trackId_segmentIndex: { trackId, segmentIndex: 1 } },
      data: { status: "recording", durationMs: null },
    });
    const full = await storeFullRecording(sessionId, trackId);

    const res = await completeAsHost({ sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
  });

  it("completes a failed track from the full recording", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    await modules.db.track.update({
      where: { id: trackId },
      data: { status: "failed", partial: true },
    });
    const full = await storeFullRecording(sessionId, trackId);

    const res = await completeAsHost({ sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ status: "complete", partial: false });
  });

  it("completes a failed track despite a newer segment that never delivered audio", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    await addSecondSegment(sessionId, trackId);
    await modules.db.trackSegment.update({
      where: { trackId_segmentIndex: { trackId, segmentIndex: 1 } },
      data: { status: "recording", durationMs: null },
    });
    await modules.db.track.update({
      where: { id: trackId },
      data: { status: "failed" },
    });
    const full = await storeFullRecording(sessionId, trackId);

    const res = await completeAsHost({ sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
    await expect(
      modules.db.track.findUnique({ where: { id: trackId } }),
    ).resolves.toMatchObject({ status: "complete" });
  });

  it("lets a track's own guest and the host start on it again", async () => {
    const sessionId = await createSession("Start again");
    const trackId = `track-${randomUUID()}`;
    const start = async (headers: Record<string, string>) =>
      modules.presignUpload(
        postJson(
          "/api/upload/presign",
          {
            sessionId,
            trackId,
            segmentId: `segment-${randomUUID()}`,
            partNumber: 0,
            participantName: "Integration Guest",
          },
          headers,
        ),
      );
    const owner = await guestHeaders(sessionId, "guest_owner");

    expect((await start(owner)).status).toBe(200);
    expect((await start(owner)).status).toBe(200);
    expect((await start(await hostHeaders())).status).toBe(200);
  });

  it("completes for a guest who rejoined under a new id with the recording's token", async () => {
    const { sessionId, trackId, recordingToken } = await rebuiltTrack();
    const full = await storeFullRecording(sessionId, trackId);

    const res = await modules.completeUpload(
      postJson(
        "/api/upload/complete",
        { sessionId, trackId, durationMs: 120 },
        {
          ...(await guestHeaders(sessionId, "guest_rejoined")),
          ...tokenHeader(recordingToken),
        },
      ),
    );

    expect(res.status).toBe(200);
    await expect(stored(sessionId, trackId)).resolves.toEqual(full);
  });

  it("lets only the guest who recorded a failed track send its full recording", async () => {
    const sessionId = await createSession("Failed track of another guest");
    const { recordingToken, trackId } = await startUpload(sessionId);
    // Nothing was uploaded, so recovery fails the track and leaves its segment open.
    expect((await modules.recoverTrack(trackId)).status).toBe("failed");
    await modules.db.track.update({
      where: { id: trackId },
      data: { participantId: "guest_owner" },
    });
    const presignAs = async (headers: Record<string, string>) =>
      (
        await modules.presignUpload(
          postJson(
            "/api/upload/presign",
            { sessionId, trackId, partNumber: 9999 },
            headers,
          ),
        )
      ).status;
    const other = await guestHeaders(sessionId, "guest_other");

    await expect(presignAs(other)).resolves.toBe(403);
    await expect(
      presignAs(await guestHeaders(sessionId, "guest_owner")),
    ).resolves.toBe(200);
    await expect(
      presignAs({ ...other, ...tokenHeader(recordingToken) }),
    ).resolves.toBe(200);
  });

  it("still lets any guest in the session upload into an open track", async () => {
    const sessionId = await createSession("Open track");
    const { trackId } = await startUpload(sessionId);

    const res = await modules.presignUpload(
      postJson(
        "/api/upload/presign",
        { sessionId, trackId, partNumber: 1 },
        await guestHeaders(sessionId, "guest_other"),
      ),
    );

    expect(res.status).toBe(200);
  });

  it("does not overwrite a preserved source with the logical track", async () => {
    const { sessionId, trackId } = await rebuiltTrack();
    const sourceKey = modules.s3.trackSegmentSourceRecordingKey(
      sessionId,
      trackId,
      trackId,
    );
    // Differs from the logical track, as it does once segments were joined.
    const source = new Uint8Array([7]);
    await modules.s3.putObjectBytes(sourceKey, source);
    await storeFullRecording(sessionId, trackId);

    const res = await completeAsHost({ sessionId, trackId, durationMs: 120 });

    expect(res.status).toBe(200);
    await expect(modules.s3.getObjectBytes(sourceKey)).resolves.toEqual(source);
  });

  it("returns the session's own fields along with its tracks", async () => {
    const sessionId = await createSession("Named session");
    const { getSession } = await import("@/lib/sessions");

    const body = await (await getSession(sessionId)).json();

    expect(body).toMatchObject({ id: sessionId, name: "Named session", tracks: [] });
  });
});
