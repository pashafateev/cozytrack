// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { SessionApiError } from "../../mobile/src/core/session-api";
import { deferred, host, liveState, ready, startControl, stoppedState, uuid } from "./fixtures";

const nextTake = {
  ...liveState, sessionStartedAt: "2026-08-01T13:00:00.000Z",
  take: { ...liveState.take!, id: "take-2", startedAt: "2026-08-01T13:00:00.000Z" },
};

describe("a start that fails on a brief network problem", () => {
  it("is retried after the state read fails, without a room reconnect", async () => {
    const h = await ready();
    expect(h.coordinator.needsStartRetry()).toBe(false);
    h.sessionApi.getRecordingState.mockRejectedValueOnce(new TypeError("offline"));
    await expect(h.coordinator.handleControl(startControl, host)).rejects.toThrow("offline");
    expect(h.coordinator.needsStartRetry()).toBe(true);
    await h.coordinator.catchUp();
    expect(h.coordinator.getState().phase).toBe("recording");
    expect(h.coordinator.needsStartRetry()).toBe(false);
  });

  it.each([new TypeError("response lost"), new SessionApiError("unavailable", 503)])(
    "repeats the same admission, so a lost response cannot leave an empty segment (%s)", async (failure) => {
      const h = await ready();
      h.sessionApi.beginRecording.mockRejectedValueOnce(failure);
      await expect(h.coordinator.handleControl(startControl, host)).rejects.toThrow(failure.message);
      expect(h.coordinator.needsStartRetry()).toBe(true);
      await h.coordinator.catchUp();
      expect(h.sessionApi.beginRecording.mock.calls.map(([input]) => input.trackId)).toEqual([uuid(100), uuid(100)]);
      expect(h.recorder.start).toHaveBeenCalledExactlyOnceWith(uuid(100));
      expect(h.coordinator.needsStartRetry()).toBe(false);
    },
  );

  it.each([
    ["the server refuses", (h: Awaited<ReturnType<typeof ready>>) =>
      h.sessionApi.beginRecording.mockRejectedValueOnce(new SessionApiError("finalized", 409))],
    ["the microphone fails", (h: Awaited<ReturnType<typeof ready>>) =>
      h.recorder.start.mockRejectedValueOnce(new Error("microphone failed"))],
  ])("is not retried when %s, which would repeat for the whole take", async (_reason, fail) => {
    const h = await ready();
    fail(h);
    await expect(h.coordinator.handleControl(startControl, host)).rejects.toThrow();
    expect(h.coordinator.needsStartRetry()).toBe(false);
  });

  it("is given up once the host stops or the guest leaves", async () => {
    for (const end of ["host", "leave"]) {
      const h = await ready();
      h.sessionApi.getRecordingState.mockRejectedValueOnce(new TypeError("offline"));
      await expect(h.coordinator.handleControl(startControl, host)).rejects.toThrow("offline");
      if (end === "host") await h.coordinator.handleControl({ type: "recording_stop" }, host);
      else await h.coordinator.stopCapture();
      expect(h.coordinator.needsStartRetry()).toBe(false);
    }
  });

  it("does not start a take that ended while the network was down", async () => {
    const h = await ready();
    h.sessionApi.getRecordingState.mockRejectedValueOnce(new TypeError("offline"));
    await expect(h.coordinator.handleControl(startControl, host)).rejects.toThrow("offline");
    h.sessionApi.getRecordingState.mockResolvedValue(stoppedState);
    await h.coordinator.catchUp();
    expect(h.coordinator.needsStartRetry()).toBe(false);
    expect(h.sessionApi.beginRecording).not.toHaveBeenCalled();
  });
});

describe("a host stop missed while an earlier take is still uploading", () => {
  it("is still noticed by the next check", async () => {
    const h = await ready();
    const upload = deferred<void>();
    h.uploadFile.mockReturnValueOnce(upload.promise);
    await h.coordinator.catchUp();
    h.sessionApi.getRecordingState.mockResolvedValue(nextTake);
    await h.coordinator.catchUp(); // Ends take 1 and starts take 2.
    await vi.waitFor(() => expect(h.uploadFile).toHaveBeenCalledTimes(1));
    expect(h.coordinator.getState().active?.identity.takeId).toBe("take-2");
    h.sessionApi.getRecordingState.mockResolvedValue(stoppedState);
    await h.coordinator.catchUp();
    expect(h.recorder.stop).toHaveBeenCalledTimes(2);
    expect(h.coordinator.getState().active).toBeNull();
    upload.resolve();
    await vi.waitFor(() => expect(h.recordings.size).toBe(0));
  });

  it.each([
    ["the network", (h: Awaited<ReturnType<typeof ready>>) =>
      h.sessionApi.beginRecording.mockRejectedValueOnce(new TypeError("cannot start"))],
    ["the microphone", (h: Awaited<ReturnType<typeof ready>>) =>
      h.recorder.start.mockRejectedValueOnce(new Error("cannot start"))],
  ])("still sends the earlier take when %s prevents the next one from starting", async (_reason, fail) => {
    const h = await ready();
    await h.coordinator.catchUp();
    h.sessionApi.getRecordingState.mockResolvedValue(nextTake);
    fail(h);
    await expect(h.coordinator.catchUp()).rejects.toThrow("cannot start");
    await vi.waitFor(() => expect(h.recordings.has(uuid(100))).toBe(false));
    expect(h.uploadFile).toHaveBeenCalledExactlyOnceWith(uuid(100), expect.any(String));
  });
});
