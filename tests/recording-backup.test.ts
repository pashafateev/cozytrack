import { describe, expect, it, vi } from "vitest";
import {
  MemoryRecordingBackupBackend,
  RecordingBackupStore,
  type RecordingBackupClearReason,
} from "@/lib/recording-backup";
import { retryLocalRecordingBackupUpload } from "@/lib/recording-backup-upload";

function blob(value: string): Blob {
  return new Blob([value], { type: "audio/webm" });
}

describe("recording backup store", () => {
  it("preserves the initial storage failure without attempting a second state write", async () => {
    const store = new RecordingBackupStore(new MemoryRecordingBackupBackend(true));
    const manifest = await store.startBackup({ sessionId: "session-1", trackId: "track-1", participantName: "Alice" });
    const failure = new Error("storage unavailable");
    vi.spyOn(store, "markBackupUploading").mockRejectedValueOnce(failure);
    const markFailed = vi.spyOn(store, "markBackupFailed").mockRejectedValue(new Error("second write failed"));
    await expect(retryLocalRecordingBackupUpload(manifest, { backupStore: store })).rejects.toBe(failure);
    expect(markFailed).not.toHaveBeenCalled();
  });

  it("persists a manifest with chunk upload state and recovery metadata", async () => {
    const store = new RecordingBackupStore(
      new MemoryRecordingBackupBackend(true),
    );

    const manifest = await store.startBackup({
      sessionId: "session-1",
      trackId: "track-1",
      participantName: "Alice",
      recordingToken: "recording-token",
    });

    expect(manifest).toMatchObject({
      id: "session-1:track-1",
      sessionId: "session-1",
      trackId: "track-1",
      participantName: "Alice",
      recordingToken: "recording-token",
      persistentStorage: true,
      state: "recording",
      chunks: [],
    });

    const withChunk = await store.saveChunk({
      sessionId: "session-1",
      trackId: "track-1",
      chunkIndex: 0,
      chunk: blob("first"),
      capturedAt: new Date("2026-05-31T10:00:00.000Z"),
    });

    expect(withChunk.chunks).toEqual([
      expect.objectContaining({
        chunkIndex: 0,
        byteSize: 5,
        capturedAt: "2026-05-31T10:00:00.000Z",
        uploadStatus: "pending",
        storage: "indexeddb",
      }),
    ]);

    const uploaded = await store.markChunkUploaded("session-1", "track-1", 0);
    expect(uploaded.chunks[0]).toMatchObject({
      uploadStatus: "uploaded",
      uploadedAt: expect.any(String),
    });

    await store.saveChunk({
      sessionId: "session-1",
      trackId: "track-1",
      chunkIndex: 1,
      chunk: blob("second"),
    });
    const failed = await store.markChunkFailed(
      "session-1",
      "track-1",
      1,
      new Error("S3 rejected the chunk"),
    );

    expect(failed.state).toBe("failed");
    expect(failed.lastError).toBe("S3 rejected the chunk");
    expect(failed.chunks[1]).toMatchObject({
      uploadStatus: "failed",
      error: "S3 rejected the chunk",
    });
  });

  it.each([
    { missing: "first", saved: [1, 2], expected: undefined },
    { missing: "middle", saved: [0, 2], expected: undefined },
    { missing: "last", saved: [0, 1], expected: 3 },
  ])("keeps the local copy when retry is missing the $missing chunk", async ({ saved, expected }) => {
    const store = new RecordingBackupStore(new MemoryRecordingBackupBackend());
    const ids = { sessionId: "s", trackId: "t" };
    const { id } = await store.startBackup({ ...ids, participantName: "A" });
    for (const chunkIndex of saved) {
      await store.saveChunk({ ...ids, chunkIndex, chunk: blob(String(chunkIndex)) });
    }
    await store.markBackupAvailable(id, 15000, expected);
    const failed = await store.markBackupFailed(id, new Error("offline"));
    const requests: string[] = [];
    await expect(retryLocalRecordingBackupUpload(failed, {
      backupStore: store,
      getPresignedUploadUrl: async () => {
        requests.push("presign");
        return "https://storage.example/final";
      },
      uploadChunk: async () => {},
      completeUpload: async () => {},
    })).rejects.toThrow(/incomplete/i);
    expect(requests).toEqual([]);
    // Still available to the guest for manual recovery.
    expect(await (await store.buildRecordingBlob(id)).text()).toBe(saved.join(""));
  });

  it("retries a failed remote upload from local chunks", async () => {
    const store = new RecordingBackupStore(
      new MemoryRecordingBackupBackend(true),
    );
    const manifest = await store.startBackup({
      sessionId: "session-1",
      trackId: "track-1",
      participantName: "Alice",
      recordingToken: "recording-token",
    });
    await store.saveChunk({
      sessionId: "session-1",
      trackId: "track-1",
      chunkIndex: 0,
      chunk: blob("first"),
    });
    await store.saveChunk({
      sessionId: "session-1",
      trackId: "track-1",
      chunkIndex: 1,
      chunk: blob("second"),
    });
    const failed = await store.markBackupFailed(
      manifest.id,
      new Error("final upload failed"),
    );

    const getPresignedUploadUrl = vi
      .fn()
      .mockResolvedValue("https://s3.example/final");
    const uploadChunk = vi.fn().mockResolvedValue(undefined);
    const completeUpload = vi.fn().mockResolvedValue(undefined);

    const diagnosticContext = {
      sessionId: "session-1", trackId: "track-1", segmentId: "track-1",
      attemptId: "retry-attempt", kind: "retry" as const,
    };

    const retried = await retryLocalRecordingBackupUpload(failed, {
      backupStore: store,
      getPresignedUploadUrl,
      uploadChunk,
      completeUpload,
      diagnosticContext,
    });

    expect(getPresignedUploadUrl).toHaveBeenCalledWith(
      "session-1",
      "track-1",
      9999,
      undefined,
      { segmentId: "track-1" },
      "recording-token",
      diagnosticContext,
    );
    expect(uploadChunk).toHaveBeenCalledWith(
      "https://s3.example/final",
      expect.any(Blob),
      diagnosticContext,
    );
    const uploadedBlob = uploadChunk.mock.calls[0][1] as Blob;
    expect(await uploadedBlob.text()).toBe("firstsecond");
    expect(completeUpload).toHaveBeenCalledWith(
      "session-1",
      "track-1",
      undefined,
      "recording-token",
      "track-1",
      diagnosticContext,
    );
    expect(retried.state).toBe("available");
    await expect(store.buildRecordingBlob(manifest.id)).resolves.toBeInstanceOf(
      Blob,
    );
  });

  it("retries a non-default segment upload to that segment, not the default key", async () => {
    const store = new RecordingBackupStore(
      new MemoryRecordingBackupBackend(true),
    );
    const manifest = await store.startBackup({
      sessionId: "session-1",
      trackId: "logical-track",
      segmentId: "seg-2",
      participantName: "Alice",
      recordingToken: "recording-token",
    });

    expect(manifest).toMatchObject({
      id: "session-1:seg-2",
      trackId: "logical-track",
      segmentId: "seg-2",
    });

    await store.saveChunk({
      sessionId: "session-1",
      trackId: "logical-track",
      segmentId: "seg-2",
      chunkIndex: 0,
      chunk: blob("second-take"),
    });
    const failed = await store.markBackupFailed(
      manifest.id,
      new Error("final upload failed"),
    );

    const getPresignedUploadUrl = vi
      .fn()
      .mockResolvedValue("https://s3.example/final");
    const uploadChunk = vi.fn().mockResolvedValue(undefined);
    const completeUpload = vi.fn().mockResolvedValue(undefined);

    await retryLocalRecordingBackupUpload(failed, {
      backupStore: store,
      getPresignedUploadUrl,
      uploadChunk,
      completeUpload,
    });

    expect(getPresignedUploadUrl).toHaveBeenCalledWith(
      "session-1",
      "logical-track",
      9999,
      undefined,
      { segmentId: "seg-2" },
      "recording-token",
      expect.objectContaining({ kind: "retry", segmentId: "seg-2", attemptId: expect.any(String) }),
    );
    expect(completeUpload).toHaveBeenCalledWith(
      "session-1",
      "logical-track",
      undefined,
      "recording-token",
      "seg-2",
      expect.objectContaining({ kind: "retry", segmentId: "seg-2", attemptId: expect.any(String) }),
    );
  });

  it("keeps per-segment backups separate for the same logical track", async () => {
    const store = new RecordingBackupStore(
      new MemoryRecordingBackupBackend(true),
    );

    const firstTake = await store.startBackup({
      sessionId: "session-1",
      trackId: "logical-track",
      participantName: "Alice",
    });
    await store.saveChunk({
      sessionId: "session-1",
      trackId: "logical-track",
      chunkIndex: 0,
      chunk: blob("take-one"),
    });

    const secondTake = await store.startBackup({
      sessionId: "session-1",
      trackId: "logical-track",
      segmentId: "seg-2",
      participantName: "Alice",
    });
    await store.saveChunk({
      sessionId: "session-1",
      trackId: "logical-track",
      segmentId: "seg-2",
      chunkIndex: 0,
      chunk: blob("take-two"),
    });

    // Re-recording the same logical track must not clobber the previous
    // attempt's local backup — it may still be pending a retry.
    expect(secondTake.id).not.toBe(firstTake.id);
    const firstBlob = await store.buildRecordingBlob(firstTake.id);
    expect(await firstBlob.text()).toBe("take-one");
    const secondBlob = await store.buildRecordingBlob(secondTake.id);
    expect(await secondBlob.text()).toBe("take-two");
  });

  it("clears local chunks only for explicit user or verified-upload cleanup", async () => {
    const store = new RecordingBackupStore(
      new MemoryRecordingBackupBackend(true),
    );
    const manifest = await store.startBackup({
      sessionId: "session-1",
      trackId: "track-1",
      participantName: "Alice",
    });
    await store.saveChunk({
      sessionId: "session-1",
      trackId: "track-1",
      chunkIndex: 0,
      chunk: blob("first"),
    });

    await expect(
      store.clearBackup(
        manifest.id,
        "implicit" as RecordingBackupClearReason,
      ),
    ).rejects.toThrow("explicit reason");
    expect(await store.getBackup(manifest.id)).not.toBeNull();

    await store.clearBackup(manifest.id, "user-confirmed");

    expect(await store.getBackup(manifest.id)).toBeNull();
    await expect(store.buildRecordingBlob(manifest.id)).rejects.toThrow(
      "not found",
    );
  });
});
