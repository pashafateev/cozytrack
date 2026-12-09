import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  completeUpload,
  getPresignedUploadTarget,
  getPresignedUploadUrl,
  uploadChunk,
} from "@/lib/upload";

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("upload client auth", () => {
  it("returns the recording token from the initial presign response", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        url: "https://s3.example/chunk-0",
        recordingToken: "recording-token",
        trackId: "logical-track",
        segmentId: "segment-1",
      }),
    );

    const target = await getPresignedUploadTarget(
      "session-1",
      "track-1",
      0,
      "Alice",
    );

    expect(target).toEqual({
      url: "https://s3.example/chunk-0",
      recordingToken: "recording-token",
      trackId: "logical-track",
      segmentId: "segment-1",
    });
  });

  it("sends the recording token when requesting later chunk presigns", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ url: "https://s3.example/47" }),
    );

    await getPresignedUploadUrl(
      "session-1",
      "track-1",
      47,
      undefined,
      undefined,
      "recording-token",
    );

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/upload/presign",
      expect.objectContaining({
        headers: {
          "Content-Type": "application/json",
          "X-Cozytrack-Recording-Token": "recording-token",
        },
      }),
    );
  });

  it("sends recording metadata when starting a recording", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ url: "https://s3.example/chunk-0" }),
    );

    await getPresignedUploadTarget("session-1", "track-1", 0, "Alice", {
      deviceInfo: {
        deviceLabel: "Shure MV7",
        deviceId: "usb-mic",
        isBuiltInMic: false,
      },
      sessionStartedAt: "2026-06-27T19:42:00.000Z",
      takeId: "take-1",
    });

    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({
      sessionId: "session-1",
      trackId: "track-1",
      partNumber: 0,
      participantName: "Alice",
      deviceLabel: "Shure MV7",
      deviceId: "usb-mic",
      isBuiltInMic: false,
      sessionStartedAt: "2026-06-27T19:42:00.000Z",
      takeId: "take-1",
    });
  });

  it("sends the recording token when completing the upload", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "complete" }));

    await completeUpload("session-1", "track-1", 12345, "recording-token");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/upload/complete",
      expect.objectContaining({
        headers: {
          "Content-Type": "application/json",
          "X-Cozytrack-Recording-Token": "recording-token",
        },
      }),
    );
  });

  it("sends capture stats with the completion when the recorder measured them", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "complete" }));
    const captureStats = {
      captureWallDurationMs: 60_000,
      driftPpm: -520,
      driftStdErrPpm: 4,
      driftSampleCount: 12,
      driftSpanMs: 55_000,
      driftEndpointPpm: -515,
      recorderUserAgent: "TestAgent/1.0",
    };

    await completeUpload(
      "session-1", "track-1", 60_010, "recording-token", "segment-1", undefined, captureStats,
    );

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).toMatchObject({
      sessionId: "session-1",
      trackId: "track-1",
      durationMs: 60_010,
      segmentId: "segment-1",
      captureStats,
    });
  });

  it("omits capture stats from the completion when there are none", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ status: "complete" }));

    await completeUpload("session-1", "track-1", 12345, "recording-token");

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect("captureStats" in body).toBe(false);
  });

  it("sends create-only protection when the presigned URL requires it", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 200 }));
    const chunk = new Blob(["recording"], { type: "audio/webm" });

    await uploadChunk(
      "https://s3.example/recording.webm?X-Amz-SignedHeaders=host%3Bif-none-match",
      chunk,
    );

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("recording.webm"),
      expect.objectContaining({
        method: "PUT",
        headers: {
          "Content-Type": "audio/webm",
          "If-None-Match": "*",
        },
      }),
    );
  });

  it("treats a create-only precondition failure as an idempotent upload", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 412 }));

    await expect(
      uploadChunk(
        "https://s3.example/recording.webm?X-Amz-SignedHeaders=host%3Bif-none-match",
        new Blob(["recording"], { type: "audio/webm" }),
      ),
    ).resolves.toBeUndefined();
  });
});
