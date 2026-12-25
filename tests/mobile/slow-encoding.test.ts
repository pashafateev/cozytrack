// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { RecordingCoordinator } from "../../mobile/src/core/recording-coordinator";
import { RoomHold } from "../../mobile/src/core/room-hold";
import { deferred, guest, host, liveState, ready, retained, uuid } from "./fixtures";

const nextTake = {
  ...liveState, sessionStartedAt: "2026-08-01T13:00:00.000Z",
  take: { ...liveState.take!, id: "take-2", startedAt: "2026-08-01T13:00:00.000Z" },
};
const nextStart = { type: "recording_start", takeId: "take-2", sessionStartedAt: "2026-08-01T13:00:00.000Z" };

describe("a take that is slow to encode", () => {
  it("does not stop the next take from being captured", async () => {
    const h = await ready();
    const encoding = deferred<void>();
    h.recorder.encode.mockReturnValueOnce(encoding.promise);
    await h.coordinator.reconcile();
    const first = h.coordinator.handleControl({ type: "recording_stop" }, host);
    await vi.waitFor(() => expect(h.recorder.encode).toHaveBeenCalledExactlyOnceWith(uuid(100)));

    h.sessionApi.getRecordingState.mockResolvedValue(nextTake);
    await h.coordinator.handleControl(nextStart, host);
    expect(h.recorder.start).toHaveBeenLastCalledWith(uuid(101));
    await h.coordinator.handleControl({ type: "recording_stop" }, host);
    expect(h.recorder.stop).toHaveBeenCalledTimes(2);
    expect(h.recordings.has(uuid(100))).toBe(true);

    encoding.resolve();
    await first;
    expect(h.recordings.size).toBe(0);
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(2);
  });

  it("asks for the upload link only once the file is ready, because the link expires", async () => {
    const h = await ready([retained(1)]);
    const encoding = deferred<void>();
    h.recorder.encode.mockReturnValueOnce(encoding.promise);
    const upload = h.coordinator.retryUpload(uuid(1));
    await vi.waitFor(() => expect(h.recorder.encode).toHaveBeenCalledTimes(1));
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    encoding.resolve();
    await upload;
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
  });

  it("keeps the audio for a retry when encoding fails", async () => {
    const h = await ready([retained(1)]);
    h.recorder.encode.mockRejectedValueOnce(new Error("encoder stalled"));
    await expect(h.coordinator.retryUpload(uuid(1))).rejects.toThrow("encoder stalled");
    expect(h.recordings.get(uuid(1))).toMatchObject({ state: "failed", error: "encoder stalled" });
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    await h.coordinator.retryUpload(uuid(1));
    expect(h.recordings.size).toBe(0);
  });
});

describe("leaving during a take", () => {
  it("does not wait for the upload before the microphone can be released", async () => {
    const h = await ready();
    const upload = deferred<void>();
    h.uploadFile.mockReturnValueOnce(upload.promise);
    await h.coordinator.reconcile();
    await h.coordinator.stopCapture();
    expect(h.recorder.stop).toHaveBeenCalledTimes(1);
    expect(h.coordinator.getState()).toEqual({ phase: "idle", active: null });
    expect(h.recordings.has(uuid(100))).toBe(true);
    upload.resolve();
    await vi.waitFor(() => expect(h.recordings.size).toBe(0));
  });

  it("releases the microphone and keeps the audio when the upload fails", async () => {
    const h = await ready();
    h.sessionApi.presignFinal.mockRejectedValueOnce(new Error("offline"));
    await h.coordinator.reconcile();
    await h.coordinator.stopCapture();
    await vi.waitFor(() => expect(h.recordings.get(uuid(100))).toMatchObject({ state: "failed", error: "offline" }));
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "offline" }));
  });

  it("does not touch or resend a recording still being sent when the guest rejoins", async () => {
    const h = await ready();
    const uploads = new Map<string, Promise<void>>();
    const visit = () => new RecordingCoordinator({
      sessionApi: h.sessionApi, guest, recorder: h.recorder, store: h.store,
      uploadFile: h.uploadFile, generateId: h.generateId, uploads,
    });
    const sending = deferred<void>();
    h.uploadFile.mockReturnValueOnce(sending.promise);
    const first = visit();
    await first.recoverRetained();
    await first.reconcile();
    await first.stopCapture();
    await vi.waitFor(() => expect(h.uploadFile).toHaveBeenCalledTimes(1));

    const second = visit();
    await second.recoverRetained();
    expect(h.recordings.get(uuid(100))?.state).toBe("uploading");
    await expect(second.discard(uuid(100))).rejects.toThrow(/uploading/);
    const retry = second.retryUpload(uuid(100));
    sending.resolve();
    await retry;
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.recordings.size).toBe(0);
  });
});

describe("background hold after leaving", () => {
  function setup() {
    const native = {
      holdRoom: vi.fn(async () => {}), releaseRoom: vi.fn(async () => {}), showSending: vi.fn(async () => {}),
    };
    const uploads = new Map<string, Promise<void>>();
    return { native, uploads, hold: new RoomHold(native, uploads) };
  }

  it("ends at once when nothing is being sent", async () => {
    const { native, hold } = setup();
    await hold.start();
    await hold.stop();
    expect(native.releaseRoom).toHaveBeenCalledTimes(1);
    expect(native.showSending).not.toHaveBeenCalled();
  });

  it.each(["sent", "failed"])("lasts until the recording is %s, without delaying the leave", async (outcome) => {
    const { native, uploads, hold } = setup();
    const upload = deferred<void>();
    uploads.set("a", upload.promise);
    await hold.start();
    await hold.stop();
    expect(native.showSending).toHaveBeenCalledTimes(1);
    expect(native.releaseRoom).not.toHaveBeenCalled();
    if (outcome === "sent") upload.resolve(); else upload.reject(new Error("offline"));
    await vi.waitFor(() => expect(native.releaseRoom).toHaveBeenCalledTimes(1));
  });

  it("is not ended by an earlier visit's upload after the guest rejoins", async () => {
    const { native, uploads, hold } = setup();
    const upload = deferred<void>();
    uploads.set("a", upload.promise);
    await hold.start();
    await hold.stop();
    await hold.start();
    upload.resolve();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(native.releaseRoom).not.toHaveBeenCalled();
  });
});
