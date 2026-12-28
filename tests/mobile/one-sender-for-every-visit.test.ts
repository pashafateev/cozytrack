// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RecordingCoordinator } from "../../mobile/src/core/recording-coordinator";
import { deferred, guest, host, retained, sending, settle, uuid } from "./fixtures";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

/** The app as it is wired: one sender for its lifetime, one coordinator per visit. */
async function app(initial: Parameters<typeof sending>[0] = []) {
  const h = sending(initial);
  let nextId = 100;
  const generateId = () => uuid(nextId++);
  let current: RecordingCoordinator | null = null;
  Object.defineProperty(h.live, "capture", { get: () => current?.liveCapture() ?? null });
  const join = async () => {
    const onError = vi.fn();
    const coordinator = new RecordingCoordinator({
      sessionApi: h.sessionApi, guest, recorder: h.recorder, store: h.store,
      uploadFile: h.uploadFile, generateId, sender: h.sender, onError,
    });
    current = coordinator;
    await coordinator.recoverRetained();
    return { coordinator, onError };
  };
  await h.sender.start();
  await settle();
  return { ...h, join };
}

describe("a take recorded during a visit", () => {
  it("is sent by the app's sender when the host stops it", async () => {
    const h = await app();
    const { coordinator } = await h.join();
    await coordinator.catchUp();
    await coordinator.handleControl({ type: "recording_stop" }, host);
    expect(h.recordings.size).toBe(0);
    expect(h.sessionApi.reportStatus.mock.calls.map(([, status]) => (status as { recordingStatus: string }).recordingStatus))
      .toEqual(["recording", "finalizing", "complete"]);
  });

  it("is tried again by the sender after the guest has left, if it could not be sent", async () => {
    const h = await app();
    const { coordinator } = await h.join();
    await coordinator.catchUp();
    h.sessionApi.presignFinal.mockRejectedValueOnce(new TypeError("Network request failed"));
    await coordinator.stopCapture();
    await settle();
    expect(h.recordings.get(uuid(100))).toMatchObject({ state: "failed", error: "Network request failed" });
    await vi.advanceTimersByTimeAsync(5000);
    await settle();
    expect(h.recordings.size).toBe(0);
  });

  it("is not touched by the sender while it is being recorded", async () => {
    const h = await app([retained(1)]);
    const { coordinator } = await h.join();
    await coordinator.catchUp();
    await h.sender.wake();
    await settle();
    expect(h.recorder.recover).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(100))?.state).toBe("recording");
    await expect(h.sender.send(uuid(100))).rejects.toThrow(/active/);
    await expect(h.sender.discard(uuid(100))).rejects.toThrow(/active/);
    expect(coordinator.getState().phase).toBe("recording");
  });

  it("is not mistaken for one the app was closed during while its capture is still starting", async () => {
    const h = await app();
    const { coordinator } = await h.join();
    const create = h.store.create.getMockImplementation()!;
    const saved = deferred<void>();
    h.store.create.mockImplementationOnce(async (recording) => {
      await create(recording);
      await saved.promise;
    });
    const start = coordinator.catchUp();
    await settle();
    // Its details are on the phone, but the recorder has not started yet.
    expect(h.recordings.get(uuid(100))?.state).toBe("recording");
    await h.sender.wake();
    await settle();
    expect(h.recorder.recover).not.toHaveBeenCalled();
    saved.resolve();
    await start;
    expect(coordinator.getState().phase).toBe("recording");
    expect(h.recordings.get(uuid(100))?.interrupted).toBeUndefined();
  });

  it("that was cut short is kept for the guest to send, not sent by the sender", async () => {
    const h = await app();
    const { coordinator } = await h.join();
    await coordinator.catchUp();
    h.recorder.stop.mockResolvedValueOnce({ durationMs: 800, interrupted: true, error: "Native sample queue overflow" });
    await coordinator.stop();
    await h.sender.wake();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(100))).toMatchObject({ state: "failed", interrupted: true });
  });
});

describe("a take still being sent when the guest joins again", () => {
  it("is neither recovered nor sent a second time by the new visit", async () => {
    const h = await app();
    const first = await h.join();
    const upload = deferred<void>();
    h.uploadFile.mockReturnValueOnce(upload.promise);
    await first.coordinator.catchUp();
    await first.coordinator.stopCapture();
    await settle();
    expect(h.uploadFile).toHaveBeenCalledTimes(1);

    const second = await h.join();
    expect(h.recordings.get(uuid(100))?.state).toBe("uploading");
    await expect(second.coordinator.discard(uuid(100))).rejects.toThrow(/uploading/);
    const retry = second.coordinator.retryUpload(uuid(100));
    expect(retry).toBe(h.sender.inFlight.get(uuid(100)));
    upload.resolve();
    await retry;
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(1);
    expect(h.recordings.size).toBe(0);
  });
});
