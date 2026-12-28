// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { GuestVisit } from "../../mobile/src/core/guest-visit";
import { RecordingCoordinator } from "../../mobile/src/core/recording-coordinator";
import { deferred, guest, host, ready, stoppedState, uuid } from "./fixtures";

const stopControl = { type: "recording_stop" };

async function recordingVisit() {
  const h = await ready();
  const conversation = { disconnect: vi.fn(async () => { h.events.push("room:disconnect"); }) };
  const visit = new GuestVisit(h.coordinator, conversation, () => true);
  visit.ready = true;
  await h.coordinator.catchUp();
  expect(h.coordinator.getState().phase).toBe("recording");
  h.events.length = 0;
  return { ...h, conversation, visit };
}

describe("leaving the room", () => {
  it("saves the take, releases the room, and lets the upload continue", async () => {
    const h = await recordingVisit();
    const upload = deferred<void>();
    h.uploadFile.mockReturnValueOnce(upload.promise);
    await expect(h.visit.leave()).resolves.toBeNull();
    expect(h.events.slice(0, 2)).toEqual(["recorder:stop", "store:available"]);
    expect(h.conversation.disconnect).toHaveBeenCalledTimes(1);
    expect(h.visit.ready).toBe(false);
    expect(h.recordings.has(uuid(100))).toBe(true);
    upload.resolve();
    await vi.waitFor(() => expect(h.recordings.size).toBe(0));
  });

  it("releases the room when nothing is being recorded", async () => {
    const h = await ready();
    const conversation = { disconnect: vi.fn(async () => {}) };
    const visit = new GuestVisit(h.coordinator, conversation, () => true);
    visit.ready = true;
    await expect(visit.leave()).resolves.toBeNull();
    expect(conversation.disconnect).toHaveBeenCalledTimes(1);
    expect(h.recorder.stop).not.toHaveBeenCalled();
  });

  it("ignores host controls once the guest is leaving", async () => {
    const h = await recordingVisit();
    await h.visit.leave();
    h.recorder.start.mockClear();
    await h.visit.handleControl({ type: "recording_start", takeId: "take-1", sessionStartedAt: "2026-08-01T12:00:00.000Z" }, host);
    expect(h.recorder.start).not.toHaveBeenCalled();
  });
});

describe("leaving when the recording's details cannot be saved", () => {
  it("still releases the microphone, tells the guest, and keeps the audio recoverable", async () => {
    const h = await recordingVisit();
    h.store.update.mockRejectedValueOnce(new Error("No space left on device"));
    const problem = await h.visit.leave();
    expect(h.conversation.disconnect).toHaveBeenCalledTimes(1);
    expect(problem?.message).toMatch(/left the room.*could not be saved.*audio is kept on this phone/i);
    expect(problem?.message).toContain("No space left on device");

    const next = new RecordingCoordinator({
      sessionApi: h.sessionApi, guest, recorder: h.recorder, store: h.store,
      uploadFile: h.uploadFile, generateId: h.generateId,
    });
    await expect(next.recoverRetained()).resolves.toEqual([
      expect.objectContaining({ id: uuid(100), state: "available", durationMs: 900 }),
    ]);
  });
});

describe("leaving when the recorder cannot be stopped", () => {
  async function failedLeave() {
    const h = await recordingVisit();
    h.recorder.stop.mockRejectedValueOnce(new Error("recorder stuck"));
    await expect(h.visit.leave()).rejects.toThrow(/recorder stuck/);
    expect(h.conversation.disconnect).not.toHaveBeenCalled();
    return h;
  }

  it("stays in the room and still follows the host's stop", async () => {
    const h = await failedLeave();
    await h.visit.handleControl(stopControl, host);
    expect(h.recorder.stop).toHaveBeenCalledTimes(2);
    expect(h.events).toContain("store:available");
    expect(h.coordinator.getState()).toEqual({ phase: "idle", active: null });
  });

  it("keeps checking the server, so a missed host stop is caught", async () => {
    const h = await failedLeave();
    expect(h.visit.ready).toBe(true);
    expect(h.visit.needsRegularCheck()).toBe(true);
    h.sessionApi.getRecordingState.mockResolvedValue(stoppedState);
    await h.coordinator.catchUp();
    expect(h.recorder.stop).toHaveBeenCalledTimes(2);
    expect(h.visit.needsRegularCheck()).toBe(false);
  });

  it("lets the guest leave again", async () => {
    const h = await failedLeave();
    await expect(h.visit.leave()).resolves.toBeNull();
    expect(h.conversation.disconnect).toHaveBeenCalledTimes(1);
    expect(h.visit.ready).toBe(false);
  });
});

describe("leaving when the room reports an error while closing", () => {
  it("still ends the visit and passes the error on", async () => {
    const h = await recordingVisit();
    h.conversation.disconnect.mockRejectedValueOnce(new Error("socket broke"));
    const problem = await h.visit.leave();
    expect(problem?.message).toContain("socket broke");
    expect(h.visit.ready).toBe(false);
    await vi.waitFor(() => expect(h.recordings.size).toBe(0));
  });

  it("reports both problems when the details could not be saved either", async () => {
    const h = await recordingVisit();
    h.store.update.mockRejectedValueOnce(new Error("No space left on device"));
    h.conversation.disconnect.mockRejectedValueOnce(new Error("socket broke"));
    const problem = await h.visit.leave();
    expect(problem?.message).toContain("No space left on device");
    expect(problem?.message).toContain("socket broke");
  });
});
