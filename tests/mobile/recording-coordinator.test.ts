// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type { RecordingState } from "../../mobile/src/core/contracts";
import {
  deferred,
  guest,
  harness,
  host,
  liveState,
  ready,
  retained,
  startControl,
  stoppedState,
  uuid,
} from "./fixtures";

describe("guest authoritative capture", () => {
  it("requires a separate startup recovery scan before capture", async () => {
    const h = harness();
    await expect(h.coordinator.reconcile()).rejects.toThrow(/recoverRetained/);
    expect(h.sessionApi.getRecordingState).not.toHaveBeenCalled();
    expect(h.recorder.start).not.toHaveBeenCalled();
  });

  it("persists the complete server-returned identity before starting the recorder", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    expect(h.events).toEqual(["api:begin", "store:create", "recorder:start"]);
    expect(h.recordings.get(uuid(100))).toEqual({
      id: uuid(100), state: "recording",
      identity: {
        origin: h.sessionApi.origin, sessionId: guest.sessionId, takeId: liveState.take!.id,
        sessionStartedAt: liveState.sessionStartedAt, trackId: "logical-track",
        segmentId: uuid(100), participantId: guest.participantId,
        participantName: guest.name, recordingToken: `token-${uuid(100)}`,
      },
    });
    expect(h.coordinator.getState().phase).toBe("recording");
    expect(h.sessionApi.reportStatus).toHaveBeenCalledWith(guest.sessionId, {
      takeId: liveState.take!.id, recordingStatus: "recording",
    });
  });

  it("serializes duplicate start hints and reconciles every hint without a second segment", async () => {
    const h = await ready();
    await Promise.all([
      h.coordinator.handleControl(startControl, host),
      h.coordinator.handleControl(JSON.stringify(startControl), host),
      h.coordinator.reconcile(),
    ]);
    expect(h.sessionApi.getRecordingState).toHaveBeenCalledTimes(3);
    expect(h.sessionApi.beginRecording).toHaveBeenCalledTimes(1);
    expect(h.recorder.start).toHaveBeenCalledTimes(1);
  });

  it("keeps the existing capture on reconnect/resume", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    await h.coordinator.reconcile();
    expect(h.recorder.start).toHaveBeenCalledExactlyOnceWith(uuid(100));
    expect(h.recorder.stop).not.toHaveBeenCalled();
    expect(h.store.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    { identity: "guest", metadata: '{"role":"guest"}' },
    { identity: "host" },
    { identity: "host", metadata: "not-json" },
    { identity: "guest", metadata: '{"role":"host","participantId":"host"}' },
  ])("ignores non-host controls %#, regardless of claimed role in the payload", async (sender) => {
    const h = await ready();
    await h.coordinator.handleControl({ ...startControl, role: "host" }, sender);
    await h.coordinator.handleControl({ type: "recording_stop" }, sender);
    expect(h.sessionApi.getRecordingState).not.toHaveBeenCalled();
    expect(h.recorder.start).not.toHaveBeenCalled();
    expect(h.recorder.stop).not.toHaveBeenCalled();
  });

  it.each([
    stoppedState,
    { ...liveState, take: { ...liveState.take!, status: "stopped" } },
  ])("does not restart a stopped authoritative take from a stale start hint %#", async (state) => {
    const h = await ready();
    h.sessionApi.getRecordingState.mockResolvedValue(state);
    await h.coordinator.handleControl(startControl, host);
    expect(h.sessionApi.getRecordingState).toHaveBeenCalledTimes(1);
    expect(h.sessionApi.beginRecording).not.toHaveBeenCalled();
  });

  it.each([
    { ...startControl, takeId: "older-take" },
    { ...startControl, sessionStartedAt: "2026-07-31T12:00:00.000Z" },
  ])("does not apply a stale start hint to a different active take %#", async (hint) => {
    const h = await ready();
    await h.coordinator.handleControl(hint, host);
    expect(h.sessionApi.getRecordingState).toHaveBeenCalledTimes(1);
    expect(h.recorder.start).not.toHaveBeenCalled();
  });

  it("ends local capture when authoritative GET says stopped (no stop control needed)", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    h.sessionApi.getRecordingState.mockResolvedValue(stoppedState);
    await h.coordinator.reconcile();
    expect(h.recorder.stop).toHaveBeenCalledTimes(1);
    expect(h.coordinator.getState()).toEqual({ phase: "idle", active: null });
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(1);
  });

  it("honors a host stop even offline and blocks stale starts for that captured take", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    h.sessionApi.presignFinal.mockRejectedValue(new Error("offline"));
    await expect(h.coordinator.handleControl({ type: "recording_stop" }, host)).rejects.toThrow("offline");
    await h.coordinator.handleControl(startControl, host);
    expect(h.recorder.stop).toHaveBeenCalledTimes(1);
    expect(h.recorder.start).toHaveBeenCalledTimes(1);
    expect(h.recordings.get(uuid(100))?.state).toBe("failed");
  });

  it("keeps a live capture on a failed state GET; reports the error without creating a segment", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    h.sessionApi.getRecordingState.mockRejectedValue(new Error("offline"));
    await expect(h.coordinator.reconcile()).rejects.toThrow("offline");
    expect(h.coordinator.getState().phase).toBe("recording");
    expect(h.recorder.start).toHaveBeenCalledTimes(1);
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "offline" }));
  });
});

describe("serialized asynchronous start and stop", () => {
  it.each(["local", "host"])(
    "closes an existing capture on %s stop without waiting for a hanging reconciliation GET", async (kind) => {
      const h = await ready();
      await h.coordinator.reconcile();
      const pending = deferred<RecordingState>();
      h.sessionApi.getRecordingState.mockReturnValueOnce(pending.promise);
      const reconnect = h.coordinator.reconcile();
      await vi.waitFor(() => expect(h.sessionApi.getRecordingState).toHaveBeenCalledTimes(2));
      // This must finish while the GET is still unresolved, not after its timeout.
      if (kind === "host") await h.coordinator.handleControl({ type: "recording_stop" }, host);
      else await h.coordinator.stop();
      expect(h.recorder.stop).toHaveBeenCalledTimes(1);
      expect(h.coordinator.getState()).toEqual({ phase: "idle", active: null });
      expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(1);
      pending.resolve(liveState);
      await reconnect;
      expect(h.recorder.start).toHaveBeenCalledTimes(1);
    },
  );

  it("ignores an older stopped response after a newer active snapshot starts capture", async () => {
    const h = await ready();
    const pending = deferred<RecordingState>();
    h.sessionApi.getRecordingState.mockReturnValueOnce(pending.promise);
    const older = h.coordinator.reconcile();
    await h.coordinator.reconcile();
    expect(h.coordinator.getState().active?.id).toBe(uuid(100));
    pending.resolve(stoppedState);
    await older;
    expect(h.recorder.stop).not.toHaveBeenCalled();
    expect(h.coordinator.getState().active?.id).toBe(uuid(100));
  });

  it("ignores an older active response after a newer stopped snapshot", async () => {
    const h = await ready();
    const pending = deferred<RecordingState>();
    h.sessionApi.getRecordingState.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(stoppedState);
    const older = h.coordinator.reconcile();
    await h.coordinator.reconcile();
    pending.resolve(liveState);
    await older;
    expect(h.recorder.start).not.toHaveBeenCalled();
    expect(h.sessionApi.beginRecording).not.toHaveBeenCalled();
  });

  it("does not apply a pre-stop response to a capture begun by a post-stop read", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    const pending = deferred<RecordingState>();
    h.sessionApi.getRecordingState.mockReturnValueOnce(pending.promise);
    const older = h.coordinator.reconcile();
    await h.coordinator.stop();
    const newerState: RecordingState = {
      active: true, sessionStartedAt: "2026-08-01T13:00:00.000Z",
      take: { ...liveState.take!, id: "take-2", startedAt: "2026-08-01T13:00:00.000Z" },
    };
    h.sessionApi.getRecordingState.mockResolvedValueOnce(newerState);
    await h.coordinator.reconcile();
    expect(h.coordinator.getState().active?.identity.takeId).toBe("take-2");
    pending.resolve(stoppedState);
    await older;
    expect(h.recorder.stop).toHaveBeenCalledTimes(1);
    expect(h.coordinator.getState().active?.identity.takeId).toBe("take-2");
  });

  it("invalidates a pending join GET when stop arrives", async () => {
    const h = await ready();
    const pending = deferred<RecordingState>();
    h.sessionApi.getRecordingState.mockReturnValueOnce(pending.promise);
    const start = h.coordinator.reconcile();
    await vi.waitFor(() => expect(h.sessionApi.getRecordingState).toHaveBeenCalledTimes(1));
    const stop = h.coordinator.stop();
    pending.resolve(liveState);
    await Promise.all([start, stop]);
    expect(h.sessionApi.beginRecording).not.toHaveBeenCalled();
    expect(h.recorder.start).not.toHaveBeenCalled();
  });

  it("retains the admitted segment identity when stop cancels a pending initial presign", async () => {
    const h = await ready();
    const pending = deferred<Awaited<ReturnType<typeof h.sessionApi.beginRecording>>>();
    h.sessionApi.beginRecording.mockReturnValueOnce(pending.promise);
    const start = h.coordinator.reconcile();
    await vi.waitFor(() => expect(h.sessionApi.beginRecording).toHaveBeenCalledTimes(1));
    const stop = h.coordinator.stop();
    pending.resolve({
      url: "https://storage.example/chunk0", key: "chunk0",
      trackId: "logical-track", segmentId: uuid(100), recordingToken: "token",
    });
    await Promise.all([start, stop]);
    expect(h.recorder.start).not.toHaveBeenCalled();
    expect(h.store.create).toHaveBeenCalledTimes(1);
    expect(h.recordings.get(uuid(100))).toMatchObject({
      state: "failed", interrupted: true, error: expect.stringContaining("cancelled before start"),
      identity: {
        trackId: "logical-track", segmentId: uuid(100), recordingToken: "token",
        takeId: liveState.take!.id, sessionId: guest.sessionId,
      },
    });
    expect(h.store.remove).not.toHaveBeenCalled();
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.sessionApi.completeRecording).not.toHaveBeenCalled();
    expect(h.sessionApi.reportStatus).toHaveBeenCalledWith(guest.sessionId, {
      takeId: liveState.take!.id, recordingStatus: "failed",
    });
    expect(h.coordinator.getState()).toEqual({ phase: "idle", active: null });
  });

  it("keeps cancelled admission identity discoverable after restart even when no native audio exists", async () => {
    const h = await ready();
    const pending = deferred<Awaited<ReturnType<typeof h.sessionApi.beginRecording>>>();
    h.sessionApi.beginRecording.mockReturnValueOnce(pending.promise);
    const start = h.coordinator.reconcile();
    await vi.waitFor(() => expect(h.sessionApi.beginRecording).toHaveBeenCalledTimes(1));
    const stop = h.coordinator.stop();
    pending.resolve({
      url: "https://storage.example/chunk0", key: "chunk0",
      trackId: "logical-track", segmentId: uuid(100), recordingToken: "retained-token",
    });
    await Promise.all([start, stop]);
    const marker = h.recordings.get(uuid(100))!;
    const restarted = harness([marker]);
    restarted.recorder.recover.mockRejectedValueOnce(new Error("no PCM captured"));
    expect(await restarted.coordinator.recoverRetained()).toMatchObject([{
      id: marker.id, identity: marker.identity, state: "failed", interrupted: true,
      error: "no PCM captured",
    }]);
    expect(restarted.sessionApi.presignFinal).not.toHaveBeenCalled();
    expect(restarted.sessionApi.completeRecording).not.toHaveBeenCalled();
    expect(restarted.store.remove).not.toHaveBeenCalled();
  });

  it("retains the admitted identity if writing the cancellation marker fails", async () => {
    const h = await ready();
    const pending = deferred<Awaited<ReturnType<typeof h.sessionApi.beginRecording>>>();
    h.sessionApi.beginRecording.mockReturnValueOnce(pending.promise);
    const start = h.coordinator.reconcile();
    const failed = expect(start).rejects.toThrow("manifest update failed");
    await vi.waitFor(() => expect(h.sessionApi.beginRecording).toHaveBeenCalledTimes(1));
    const stop = h.coordinator.stop();
    h.store.update.mockRejectedValueOnce(new Error("manifest update failed"));
    pending.resolve({
      url: "https://storage.example/chunk0", key: "chunk0",
      trackId: "logical-track", segmentId: uuid(100), recordingToken: "retained-token",
    });
    await Promise.all([failed, stop]);
    expect(h.recordings.get(uuid(100))?.identity).toMatchObject({
      trackId: "logical-track", segmentId: uuid(100), recordingToken: "retained-token",
    });
    expect(h.recorder.start).not.toHaveBeenCalled();
    expect(h.store.remove).not.toHaveBeenCalled();
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "manifest update failed" }));
  });

  it("retains admission identity when stop arrives during manifest persistence", async () => {
    const h = await ready();
    const pending = deferred<void>();
    const create = h.store.create.getMockImplementation()!;
    h.store.create.mockImplementationOnce(async (recording) => {
      await pending.promise;
      await create(recording);
    });
    const start = h.coordinator.reconcile();
    await vi.waitFor(() => expect(h.store.create).toHaveBeenCalledTimes(1));
    const stop = h.coordinator.stop();
    pending.resolve();
    await Promise.all([start, stop]);
    expect(h.recorder.start).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(100))).toMatchObject({
      state: "failed", interrupted: true,
      identity: { recordingToken: `token-${uuid(100)}`, segmentId: uuid(100) },
    });
  });

  it("lets a newer stopped snapshot cancel pending admission without silently dropping the server identity", async () => {
    const h = await ready();
    const pending = deferred<Awaited<ReturnType<typeof h.sessionApi.beginRecording>>>();
    h.sessionApi.beginRecording.mockReturnValueOnce(pending.promise);
    const start = h.coordinator.reconcile();
    await vi.waitFor(() => expect(h.sessionApi.beginRecording).toHaveBeenCalledTimes(1));
    h.sessionApi.getRecordingState.mockResolvedValueOnce(stoppedState);
    const stopSnapshot = h.coordinator.reconcile();
    await vi.waitFor(() => expect(h.sessionApi.getRecordingState).toHaveBeenCalledTimes(2));
    pending.resolve({
      url: "https://storage.example/chunk0", key: "chunk0",
      trackId: "logical-track", segmentId: uuid(100), recordingToken: "admitted-token",
    });
    await Promise.all([start, stopSnapshot]);
    expect(h.recorder.start).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(100))).toMatchObject({
      state: "failed", interrupted: true, error: expect.stringContaining("cancelled before start"),
      identity: { trackId: "logical-track", segmentId: uuid(100), recordingToken: "admitted-token" },
    });
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.sessionApi.completeRecording).not.toHaveBeenCalled();
  });

  it("keeps one admitted segment when a duplicate active hint resolves during initial presign", async () => {
    const h = await ready();
    const pending = deferred<Awaited<ReturnType<typeof h.sessionApi.beginRecording>>>();
    h.sessionApi.beginRecording.mockReturnValueOnce(pending.promise);
    const start = h.coordinator.reconcile();
    await vi.waitFor(() => expect(h.sessionApi.beginRecording).toHaveBeenCalledTimes(1));
    const duplicate = h.coordinator.handleControl(startControl, host);
    await vi.waitFor(() => expect(h.sessionApi.getRecordingState).toHaveBeenCalledTimes(2));
    pending.resolve({
      url: "https://storage.example/chunk0", key: "chunk0",
      trackId: "logical-track", segmentId: uuid(100), recordingToken: "token",
    });
    await Promise.all([start, duplicate]);
    expect(h.recorder.start).toHaveBeenCalledExactlyOnceWith(uuid(100));
    expect(h.sessionApi.beginRecording).toHaveBeenCalledTimes(1);
    expect(h.recordings.size).toBe(1);
    expect(h.coordinator.getState().phase).toBe("recording");
  });

  it("waits for pending native start, then stops once and persists before networking", async () => {
    const h = await ready();
    const pending = deferred<void>();
    h.recorder.start.mockImplementationOnce(async () => {
      h.events.push("recorder:start-pending");
      await pending.promise;
      h.events.push("recorder:start-resolved");
    });
    const start = h.coordinator.reconcile();
    await vi.waitFor(() => expect(h.recorder.start).toHaveBeenCalledTimes(1));
    const stop = h.coordinator.stop();
    const duplicate = h.coordinator.stop();
    expect(h.recorder.stop).not.toHaveBeenCalled();
    pending.resolve();
    await Promise.all([start, stop, duplicate]);
    expect(h.recorder.stop).toHaveBeenCalledTimes(1);
    expect(h.events).toEqual([
      "api:begin", "store:create", "recorder:start-pending", "recorder:start-resolved",
      "recorder:stop", "store:available", "store:uploading", "api:presign-final",
      "native:put", "store:uploading:uploaded", "api:complete", "store:remove",
    ]);
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(1);
  });

  it("does not let a failed native stop release capture ownership", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    h.recorder.stop.mockRejectedValueOnce(new Error("native drain unresolved"));
    await expect(h.coordinator.stop()).rejects.toThrow("native drain unresolved");
    await h.coordinator.reconcile();
    expect(h.coordinator.getState().active?.id).toBe(uuid(100));
    expect(h.recorder.start).toHaveBeenCalledTimes(1);
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    await h.coordinator.stop();
    expect(h.recorder.stop).toHaveBeenCalledTimes(2);
  });

  it("retries duration persistence without stopping an already-finalized recorder twice", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    h.store.update.mockRejectedValueOnce(new Error("manifest disk unavailable"));
    await expect(h.coordinator.stop()).rejects.toThrow("manifest disk unavailable");
    expect(h.coordinator.getState().active?.durationMs).toBe(1000);
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    await h.coordinator.stop();
    expect(h.recorder.stop).toHaveBeenCalledTimes(1);
    expect(h.recordings.size).toBe(0);
  });

  it("retains a discoverable manifest when native start fails", async () => {
    const h = await ready();
    h.recorder.start.mockRejectedValueOnce(new Error("microphone failed"));
    await expect(h.coordinator.reconcile()).rejects.toThrow("microphone failed");
    expect(h.recordings.get(uuid(100))).toMatchObject({
      state: "failed", error: "microphone failed",
      identity: { takeId: liveState.take!.id, segmentId: uuid(100) },
    });
    expect(h.store.remove).not.toHaveBeenCalled();
    expect(h.coordinator.getState().active).toBeNull();
  });

  it("never starts if backup manifest creation fails", async () => {
    const h = await ready();
    h.store.create.mockRejectedValueOnce(new Error("disk full"));
    await expect(h.coordinator.reconcile()).rejects.toThrow("disk full");
    expect(h.recorder.start).not.toHaveBeenCalled();
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
  });

  it("does not serialize a new capture behind a stalled upload of the previous segment", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    const pending = deferred<void>();
    h.uploadFile.mockReturnValueOnce(pending.promise);
    const stop = h.coordinator.stop();
    await vi.waitFor(() => expect(h.uploadFile).toHaveBeenCalledTimes(1));
    await h.coordinator.reconcile();
    expect(h.recorder.start).toHaveBeenCalledTimes(2);
    expect(h.coordinator.getState().active?.id).toBe(uuid(101));
    pending.resolve();
    await stop;
    expect(h.recordings.has(uuid(100))).toBe(false);
    expect(h.recordings.has(uuid(101))).toBe(true);
    expect(h.sessionApi.reportStatus).not.toHaveBeenCalledWith(guest.sessionId, {
      takeId: liveState.take!.id, recordingStatus: "complete",
    });
  });
});

describe("durable file upload and verified cleanup", () => {
  it("commits duration, PUT acceptance, then completion before deleting only that local file", async () => {
    const h = await ready([retained(1), retained(2)]);
    h.sessionApi.completeRecording.mockImplementationOnce(async (identity, durationMs) => {
      expect(h.recordings.get(uuid(1))).toMatchObject({
        state: "uploading", durationMs: 1000, finalUploaded: true,
      });
      expect(durationMs).toBe(1000);
      return {
        id: identity.trackId, sessionId: identity.sessionId, takeId: identity.takeId,
        participantId: identity.participantId, status: "complete",
      };
    });
    await h.coordinator.retryUpload(uuid(1));
    expect(h.uploadFile).toHaveBeenCalledExactlyOnceWith(uuid(1), "https://storage.example/recording.webm");
    expect(h.store.remove).toHaveBeenCalledExactlyOnceWith(uuid(1));
    expect(h.recordings.get(uuid(2))).toEqual(retained(2));
  });

  it.each(["presign", "put", "complete"])("retains all local data after a %s network exception", async (stage) => {
    const h = await ready([retained(1)]);
    const error = new TypeError("offline");
    if (stage === "presign") h.sessionApi.presignFinal.mockRejectedValueOnce(error);
    if (stage === "put") h.uploadFile.mockRejectedValueOnce(error);
    if (stage === "complete") h.sessionApi.completeRecording.mockRejectedValueOnce(error);
    await expect(h.coordinator.retryUpload(uuid(1))).rejects.toBe(error);
    expect(h.recordings.get(uuid(1))).toMatchObject({
      id: uuid(1), identity: retained(1).identity, durationMs: 1000, state: "failed", error: "offline",
    });
    expect(h.store.remove).not.toHaveBeenCalled();
    if (stage !== "complete") expect(h.sessionApi.completeRecording).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(1))?.finalUploaded).toBe(stage === "complete" ? true : undefined);
  });

  it.each(["failed", "pending", "uploading", "recording"])(
    "never treats logical track status %s as verified completion", async (status) => {
      const h = await ready([retained(1)]);
      h.sessionApi.completeRecording.mockImplementationOnce(async (identity) => ({
        id: identity.trackId, sessionId: identity.sessionId, takeId: identity.takeId,
        participantId: identity.participantId, status,
      }));
      await expect(h.coordinator.retryUpload(uuid(1))).rejects.toThrow(/not verified/);
      expect(h.store.remove).not.toHaveBeenCalled();
      expect(h.recordings.get(uuid(1))).toMatchObject({ state: "failed", finalUploaded: true });
      await h.coordinator.retryUpload(uuid(1));
      expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(1);
      expect(h.uploadFile).toHaveBeenCalledTimes(1);
      expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(2);
      expect(h.recordings.size).toBe(0);
    },
  );

  it.each(["id", "sessionId", "takeId", "participantId"])(
    "does not delete on a complete response with wrong %s", async (field) => {
      const h = await ready([retained(1)]);
      h.sessionApi.completeRecording.mockImplementationOnce(async (identity) => ({
        id: identity.trackId, sessionId: identity.sessionId, takeId: identity.takeId,
        participantId: identity.participantId, status: "complete", [field]: "different",
      }));
      await expect(h.coordinator.retryUpload(uuid(1))).rejects.toThrow(/not verified/);
      expect(h.store.remove).not.toHaveBeenCalled();
    },
  );

  it("does not PUT to a final target for a sibling segment", async () => {
    const h = await ready([retained(1)]);
    h.sessionApi.presignFinal.mockResolvedValueOnce({
      url: "https://storage.example/sibling", key: "sibling",
      trackId: "logical-track", segmentId: uuid(2),
    });
    await expect(h.coordinator.retryUpload(uuid(1))).rejects.toThrow(/identity mismatch/);
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.sessionApi.completeRecording).not.toHaveBeenCalled();
  });

  it("refuses cross-origin recovery credentials before any remote work", async () => {
    const foreign = retained(1);
    foreign.identity.origin = "https://other.example";
    const h = await ready([foreign]);
    await expect(h.coordinator.retryUpload(uuid(1))).rejects.toThrow(/origin/);
    expect(h.sessionApi.reportStatus).not.toHaveBeenCalled();
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    expect(h.sessionApi.completeRecording).not.toHaveBeenCalled();
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(1))).toEqual(foreign);
  });

  it("deduplicates retry uploads and refuses discard while a PUT is pending", async () => {
    const h = await ready([retained(1)]);
    const pending = deferred<void>();
    h.uploadFile.mockReturnValueOnce(pending.promise);
    const first = h.coordinator.retryUpload(uuid(1));
    const duplicate = h.coordinator.retryUpload(uuid(1));
    expect(first).toBe(duplicate);
    await vi.waitFor(() => expect(h.uploadFile).toHaveBeenCalledTimes(1));
    await expect(h.coordinator.discard(uuid(1))).rejects.toThrow(/uploading/);
    pending.resolve();
    await first;
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(1);
  });

  it("retains data if saving PUT acceptance fails and never calls completion", async () => {
    const h = await ready([retained(1)]);
    const update = h.store.update.getMockImplementation()!;
    h.store.update.mockImplementation(async (recording) => {
      if (recording.finalUploaded && recording.state === "uploading") throw new Error("disk write failed");
      await update(recording);
    });
    await expect(h.coordinator.retryUpload(uuid(1))).rejects.toThrow("disk write failed");
    expect(h.sessionApi.completeRecording).not.toHaveBeenCalled();
    expect(h.store.remove).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(1))?.state).toBe("failed");
  });

  it("lets expired status cookies fail without preventing durable upload-token recovery", async () => {
    const h = await ready([retained(1)]);
    h.sessionApi.reportStatus.mockRejectedValue(new Error("guest cookie expired"));
    await h.coordinator.retryUpload(uuid(1));
    expect(h.store.remove).toHaveBeenCalledWith(uuid(1));
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "guest cookie expired" }));
  });
});

describe("restart recovery, interruption and explicit discard", () => {
  it("recovers a killed capture separately, retains identity/warning, and does not auto-upload", async () => {
    const previous = retained(1, { state: "recording", durationMs: undefined });
    const h = harness([previous]);
    const result = await h.coordinator.recoverRetained();
    expect(result[0]).toMatchObject({
      id: previous.id, identity: previous.identity, state: "available", durationMs: 900,
      interrupted: true, error: expect.stringContaining("incomplete"),
    });
    expect(h.recorder.recover).toHaveBeenCalledExactlyOnceWith(previous.id);
    expect(h.sessionApi.getRecordingState).not.toHaveBeenCalled();
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    expect(h.uploadFile).not.toHaveBeenCalled();
    await h.coordinator.reconcile();
    expect(h.recordings.get(uuid(100))?.identity).toMatchObject({
      trackId: previous.identity.trackId, takeId: previous.identity.takeId, segmentId: uuid(100),
    });
    expect(h.recordings.get(uuid(1))?.identity).toEqual(previous.identity);
    expect(h.sessionApi.beginRecording).toHaveBeenCalledTimes(1);
    expect(h.uploadFile).not.toHaveBeenCalled();
  });

  it("resets interrupted upload state after restart and retries completion without re-PUT", async () => {
    const previous = retained(1, { state: "uploading", finalUploaded: true });
    const h = await ready([previous]);
    expect(h.recordings.get(uuid(1))?.state).toBe("available");
    await h.coordinator.retryUpload(uuid(1));
    expect(h.recorder.recover).not.toHaveBeenCalled();
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.sessionApi.completeRecording).toHaveBeenCalledWith(previous.identity, previous.durationMs);
  });

  it("keeps failed startup media discoverable when native recovery fails", async () => {
    const h = harness([retained(1, { state: "recording", durationMs: undefined })]);
    h.recorder.recover.mockRejectedValueOnce(new Error("no recoverable PCM"));
    expect(await h.coordinator.recoverRetained()).toMatchObject([{
      id: uuid(1), state: "failed", interrupted: true, error: "no recoverable PCM",
    }]);
    expect(h.store.remove).not.toHaveBeenCalled();
    expect(h.uploadFile).not.toHaveBeenCalled();
  });

  it("preserves the partial-audio warning across a restarted explicit upload", async () => {
    const previous = retained(1, {
      state: "uploading", interrupted: true, finalUploaded: true,
    });
    const h = await ready([previous]);
    expect(h.recordings.get(uuid(1))).toMatchObject({
      state: "available", interrupted: true, finalUploaded: true,
      error: expect.stringContaining("incomplete"),
    });
    expect(h.uploadFile).not.toHaveBeenCalled();
  });

  it("does not recover, upload or discard an active capture", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    await h.coordinator.recoverRetained();
    expect(h.recorder.recover).not.toHaveBeenCalled();
    await expect(h.coordinator.retryUpload(uuid(100))).rejects.toThrow(/active/);
    await expect(h.coordinator.discard(uuid(100))).rejects.toThrow(/active/);
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    expect(h.store.remove).not.toHaveBeenCalled();
  });

  it("retains interrupted native output as failed, releases capture, and requires explicit upload", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    h.recorder.stop.mockResolvedValueOnce({
      durationMs: 800, interrupted: true, error: "Native sample queue overflow",
    });
    await h.coordinator.stop();
    expect(h.coordinator.getState()).toEqual({ phase: "idle", active: null });
    expect(h.recordings.get(uuid(100))).toMatchObject({
      state: "failed", durationMs: 800, interrupted: true, error: "Native sample queue overflow",
    });
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Native sample queue overflow" }));
    await h.coordinator.retryUpload(uuid(100));
    expect(h.recorder.recover).toHaveBeenCalledExactlyOnceWith(uuid(100));
    expect(h.sessionApi.completeRecording).toHaveBeenCalledWith(
      expect.objectContaining({ segmentId: uuid(100) }), 900,
    );
  });

  it("can resume an interrupted active take as a NEW sibling while retaining the old failed capture", async () => {
    const h = await ready();
    await h.coordinator.reconcile();
    h.recorder.stop.mockResolvedValueOnce({ durationMs: 500, interrupted: true });
    await h.coordinator.stop();
    await h.coordinator.reconcile();
    const older = h.recordings.get(uuid(100))!;
    const newer = h.recordings.get(uuid(101))!;
    expect(older.state).toBe("failed");
    expect(newer.state).toBe("recording");
    expect(newer.identity.trackId).toBe(older.identity.trackId);
    expect(newer.identity.takeId).toBe(older.identity.takeId);
    expect(newer.identity.segmentId).not.toBe(older.identity.segmentId);
    expect(newer.identity.recordingToken).not.toBe(older.identity.recordingToken);
    expect(h.store.remove).not.toHaveBeenCalled();
  });

  it("supports explicit discard only of inactive local data", async () => {
    const h = await ready([retained(1), retained(2)]);
    await h.coordinator.discard(uuid(1));
    expect(h.store.remove).toHaveBeenCalledExactlyOnceWith(uuid(1));
    expect(h.recordings.get(uuid(2))).toEqual(retained(2));
    expect(h.sessionApi.completeRecording).not.toHaveBeenCalled();
  });
});
