// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomHold } from "../../mobile/src/core/room-hold";
import { SessionApiError } from "../../mobile/src/core/session-api";
import { deferred, otherOrigin, retained, sending, settle, uuid } from "./fixtures";

// Every test here runs a sender with no coordinator and no room.

const HOUR = 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

type Harness = ReturnType<typeof sending>;

async function started(initial: Parameters<typeof sending>[0] = []): Promise<Harness> {
  const h = sending(initial);
  await h.sender.start();
  await settle();
  return h;
}

async function after(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
}

function refusal(status: number): SessionApiError {
  return new SessionApiError(`Guest API request failed (${status})`, status);
}

function offline(): TypeError {
  return new TypeError("Network request failed");
}

describe("when the app is opened again", () => {
  it("sends a finished recording with no room, no call and no microphone", async () => {
    const h = await started([retained(1)]);
    expect(h.recordings.size).toBe(0);
    expect(h.events).toEqual([
      "store:uploading", "api:presign-final", "native:put", "store:uploading:uploaded",
      "api:complete", "store:remove",
    ]);
    expect(h.sessionApi.reportStatus.mock.calls.map(([, status]) => status)).toEqual([
      { takeId: "take-1", recordingStatus: "finalizing" },
      { takeId: "take-1", recordingStatus: "complete" },
    ]);
    // LiveKit is unavailable and microphone permission is denied: neither is asked for.
    expect(h.sessionApi.getLiveKitToken).not.toHaveBeenCalled();
    expect(h.sessionApi.getRecordingState).not.toHaveBeenCalled();
    expect(h.sessionApi.beginRecording).not.toHaveBeenCalled();
    expect(h.sessionApi.getGuest).not.toHaveBeenCalled();
    expect(h.recorder.start).not.toHaveBeenCalled();
    expect(h.recorder.stop).not.toHaveBeenCalled();
    expect(h.onError).not.toHaveBeenCalled();
  });

  it("sends a recording whose earlier upload failed", async () => {
    const h = await started([retained(1, { state: "failed", error: "offline" })]);
    expect(h.recordings.size).toBe(0);
    expect(h.uploadFile).toHaveBeenCalledExactlyOnceWith(uuid(1), expect.any(String));
  });

  it("sends a recording that was being sent when the app was closed, without uploading it twice", async () => {
    const h = await started([
      retained(1, { state: "uploading" }),
      retained(2, { state: "uploading", finalUploaded: true }),
    ]);
    expect(h.recordings.size).toBe(0);
    expect(h.uploadFile).toHaveBeenCalledExactlyOnceWith(uuid(1), expect.any(String));
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(2);
  });

  it("measures a recording the app was closed during and marks it cut short, without sending it", async () => {
    const h = await started([retained(1, { state: "recording", durationMs: undefined })]);
    expect(h.recorder.recover).toHaveBeenCalledExactlyOnceWith(uuid(1));
    expect(h.recordings.get(uuid(1))).toMatchObject({
      state: "available", durationMs: 900, interrupted: true, error: expect.stringContaining("incomplete"),
    });
    await after(HOUR);
    await h.sender.wake();
    await settle();
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    expect(h.uploadFile).not.toHaveBeenCalled();
    expect(h.recordings.has(uuid(1))).toBe(true);
  });

  it("sends a recording that was cut short when the guest asks", async () => {
    const h = await started([retained(1, { state: "recording", durationMs: undefined })]);
    h.recorder.recover.mockResolvedValueOnce({ durationMs: 950 });
    await h.sender.send(uuid(1));
    expect(h.recorder.recover).toHaveBeenCalledTimes(2);
    expect(h.sessionApi.completeRecording).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ segmentId: uuid(1) }), 950,
    );
    expect(h.recordings.size).toBe(0);
  });

  it("does not try again by itself when a cut-short recording the guest asked for fails to send", async () => {
    const h = await started([retained(1, { state: "failed", interrupted: true, error: "cut short" })]);
    h.sessionApi.presignFinal.mockRejectedValueOnce(offline());
    await expect(h.sender.send(uuid(1))).rejects.toThrow("Network request failed");
    await after(HOUR);
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(1);
    expect(h.recordings.get(uuid(1))).toMatchObject({ state: "failed", interrupted: true });
  });

  it("treats any recording it had to measure itself as cut short", async () => {
    // A capture that failed to start can still leave some audio behind.
    const h = await started([retained(1, { state: "failed", durationMs: undefined, error: "microphone failed" })]);
    expect(h.recordings.get(uuid(1))).toMatchObject({ state: "available", durationMs: 900, interrupted: true });
    expect(h.uploadFile).not.toHaveBeenCalled();
  });

  it("keeps a recording whose audio cannot be read, and says so once", async () => {
    const h = sending([retained(1, { state: "recording", durationMs: undefined })]);
    h.recorder.recover.mockRejectedValue(new Error("No captured microphone samples are available"));
    await h.sender.start();
    await h.sender.wake();
    await settle();
    expect(h.recordings.get(uuid(1))).toMatchObject({
      state: "failed", interrupted: true, error: "No captured microphone samples are available",
    });
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.store.remove).not.toHaveBeenCalled();
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
  });

  it("still sends the other recordings when one cannot be made ready", async () => {
    const h = sending([retained(1, { state: "uploading" }), retained(2)]);
    const update = h.store.update.getMockImplementation()!;
    h.store.update.mockImplementation(async (recording) => {
      if (recording.id === uuid(1)) throw new Error("No space left on device");
      await update(recording);
    });
    await h.sender.start();
    await settle();
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "No space left on device" }));
    expect(h.recordings.has(uuid(1))).toBe(true);
    expect(h.recordings.has(uuid(2))).toBe(false);
  });

  it("does nothing until it is started, and nothing by itself once stopped", async () => {
    const h = sending([retained(1)]);
    await h.sender.wake();
    await settle();
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();

    h.sessionApi.presignFinal.mockRejectedValue(offline());
    await h.sender.start();
    await settle();
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(1);
    h.sender.stop();
    await after(HOUR);
    await h.sender.wake();
    await settle();
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(1);
  });
});

describe("an upload that fails because the phone is offline", () => {
  it("is tried again after a delay and succeeds once the connection is back", async () => {
    const h = sending([retained(1)]);
    h.sessionApi.presignFinal.mockRejectedValueOnce(offline());
    await h.sender.start();
    await settle();
    expect(h.recordings.get(uuid(1))).toMatchObject({ state: "failed", error: "Network request failed" });
    await after(4999);
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(1);
    await after(1);
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(2);
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.recordings.size).toBe(0);
  });

  it("waits longer after each failure and stops after 12 attempts", async () => {
    const h = sending([retained(1)]);
    const times: number[] = [];
    h.sessionApi.presignFinal.mockImplementation(async () => {
      times.push(Date.now());
      throw offline();
    });
    await h.sender.start();
    await after(3 * HOUR);
    expect(times).toHaveLength(12);
    expect(times.slice(1).map((time, index) => time - times[index])).toEqual([
      5_000, 15_000, 45_000, 120_000, 300_000, 300_000, 300_000, 300_000, 300_000, 300_000, 300_000,
    ]);
    expect(h.recordings.get(uuid(1))).toMatchObject({ state: "failed", error: "Network request failed" });
  });

  it("starts again at once, from the short delay, when something wakes it", async () => {
    const h = sending([retained(1)]);
    h.sessionApi.presignFinal.mockRejectedValue(offline());
    await h.sender.start();
    await after(3 * HOUR);
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(12);

    await h.sender.wake();
    await settle();
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(13);
    await after(5000);
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(14);
    h.sessionApi.presignFinal.mockReset();
    await after(15_000);
    expect(h.recordings.size).toBe(0);
  });

  it("does not wait out the delay when woken while the connection is back", async () => {
    const h = sending([retained(1)]);
    h.sessionApi.presignFinal.mockRejectedValueOnce(offline());
    await h.sender.start();
    await settle();
    await h.sender.wake();
    await settle();
    expect(h.recordings.size).toBe(0);
    await after(HOUR);
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(1);
  });

  it("can be retried by hand while it waits, and after automatic attempts have stopped", async () => {
    const waiting = sending([retained(1)]);
    waiting.sessionApi.presignFinal.mockRejectedValueOnce(offline());
    await waiting.sender.start();
    await settle();
    await waiting.sender.send(uuid(1));
    expect(waiting.recordings.size).toBe(0);
    await after(HOUR);
    expect(waiting.uploadFile).toHaveBeenCalledTimes(1);

    const stopped = sending([retained(1)]);
    stopped.sessionApi.presignFinal.mockRejectedValue(offline());
    await stopped.sender.start();
    await after(3 * HOUR);
    stopped.sessionApi.presignFinal.mockReset();
    await stopped.sender.send(uuid(1));
    expect(stopped.recordings.size).toBe(0);
  });

  it("goes back to trying by itself when a retry by hand fails too", async () => {
    const h = sending([retained(1)]);
    h.sessionApi.presignFinal.mockRejectedValue(offline());
    await h.sender.start();
    await after(3 * HOUR);
    await expect(h.sender.send(uuid(1))).rejects.toThrow("Network request failed");
    h.sessionApi.presignFinal.mockReset();
    await after(5000);
    expect(h.recordings.size).toBe(0);
  });

  it("is reported once, not again for every automatic attempt", async () => {
    const h = sending([retained(1)]);
    h.sessionApi.presignFinal.mockRejectedValue(offline());
    await h.sender.start();
    await after(3 * HOUR);
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: "Network request failed" }));
  });

  it("is also retried when the failure was on the phone, such as encoding", async () => {
    const h = sending([retained(1)]);
    h.recorder.encode.mockRejectedValueOnce(new Error("encoder stalled"));
    await h.sender.start();
    await settle();
    expect(h.recordings.get(uuid(1))).toMatchObject({ state: "failed", error: "encoder stalled" });
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    await after(5000);
    expect(h.recordings.size).toBe(0);
  });

  it.each([503, 408, 429])("is retried when the server answers %s", async (status) => {
    const h = sending([retained(1)]);
    h.sessionApi.presignFinal.mockRejectedValueOnce(refusal(status));
    await h.sender.start();
    await after(5000);
    expect(h.recordings.size).toBe(0);
  });

  it("does not show a failed status report as an error when nobody asked for the upload", async () => {
    const h = sending([retained(1)]);
    h.sessionApi.reportStatus.mockRejectedValue(refusal(401));
    await h.sender.start();
    await settle();
    expect(h.recordings.size).toBe(0);
    expect(h.onError).not.toHaveBeenCalled();
  });
});

describe("a recording that is already being sent", () => {
  it("is not sent a second time by a retry by hand during an automatic attempt", async () => {
    const h = sending([retained(1)]);
    const upload = deferred<void>();
    h.uploadFile.mockReturnValueOnce(upload.promise);
    await h.sender.start();
    await settle();
    expect(h.uploadFile).toHaveBeenCalledTimes(1);

    const manual = h.sender.send(uuid(1));
    expect(manual).toBe(h.sender.inFlight.get(uuid(1)));
    expect(h.sender.send(uuid(1))).toBe(manual);
    upload.resolve();
    await manual;
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(1);
    expect(h.recordings.size).toBe(0);
  });

  it("is not sent a second time by a wake or by a retry that was already due", async () => {
    const h = sending([retained(1)]);
    h.sessionApi.presignFinal.mockRejectedValueOnce(offline());
    await h.sender.start();
    await settle();
    const upload = deferred<void>();
    h.uploadFile.mockReturnValueOnce(upload.promise);
    void h.sender.send(uuid(1));
    await settle();
    await h.sender.wake();
    await after(HOUR);
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
    upload.resolve();
    await settle();
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(1);
    expect(h.recordings.size).toBe(0);
  });

  it("keeps the phone awake after the guest leaves the room, until it is settled", async () => {
    const h = sending([retained(1)]);
    const native = {
      holdRoom: vi.fn(async () => {}), releaseRoom: vi.fn(async () => {}), showSending: vi.fn(async () => {}),
    };
    const hold = new RoomHold(native, h.sender.inFlight);
    const upload = deferred<void>();
    h.uploadFile.mockReturnValueOnce(upload.promise);
    await hold.start();
    await h.sender.start();
    await settle();
    expect(h.sender.inFlight.size).toBe(1);
    await hold.stop();
    expect(native.showSending).toHaveBeenCalledTimes(1);
    expect(native.releaseRoom).not.toHaveBeenCalled();
    upload.resolve();
    await settle();
    expect(h.sender.inFlight.size).toBe(0);
    expect(native.releaseRoom).toHaveBeenCalledTimes(1);
  });
});

describe("the phone's copy", () => {
  it("is kept when the upload was accepted but confirming it failed, and is not uploaded again", async () => {
    const h = sending([retained(1)]);
    h.sessionApi.completeRecording.mockRejectedValueOnce(refusal(503));
    await h.sender.start();
    await settle();
    expect(h.recordings.get(uuid(1))).toMatchObject({ state: "failed", finalUploaded: true, durationMs: 1000 });
    expect(h.store.remove).not.toHaveBeenCalled();

    await after(5000);
    expect(h.recordings.size).toBe(0);
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(1);
    expect(h.uploadFile).toHaveBeenCalledTimes(1);
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(2);
  });

  it.each(["uploading", "failed"])(
    "is kept when the server answers without confirming the recording is complete (%s)", async (status) => {
      const h = sending([retained(1)]);
      h.sessionApi.completeRecording.mockImplementation(async (identity) => ({
        id: identity.trackId, sessionId: identity.sessionId, takeId: identity.takeId,
        participantId: identity.participantId, status,
      }));
      await h.sender.start();
      await after(3 * HOUR);
      expect(h.store.remove).not.toHaveBeenCalled();
      expect(h.recordings.get(uuid(1))).toMatchObject({
        state: "failed", finalUploaded: true, error: expect.stringContaining("not verified"),
      });
      expect(h.uploadFile).toHaveBeenCalledTimes(1);
    },
  );

  it("is removed only for the recording the server confirmed", async () => {
    const h = sending([retained(1), retained(2)]);
    h.uploadFile.mockImplementation(async (id) => {
      if (id === uuid(2)) throw offline();
    });
    await h.sender.start();
    await settle();
    expect(h.store.remove).toHaveBeenCalledExactlyOnceWith(uuid(1));
    expect(h.recordings.get(uuid(2))).toMatchObject({ state: "failed", durationMs: 1000 });
    expect(h.recordings.get(uuid(2))?.finalUploaded).toBeUndefined();
  });
});

describe("an expired sign-in and upload token", () => {
  async function expired(): Promise<Harness> {
    const h = sending([retained(1)]);
    h.sessionApi.presignFinal.mockRejectedValue(refusal(401));
    await h.sender.start();
    await settle();
    return h;
  }

  it("tells the guest to join again with a fresh invite, and keeps the recording", async () => {
    const h = await expired();
    const told = /sign-in.*expired.*join the session again with a fresh invite.*will then be sent/i;
    expect(h.recordings.get(uuid(1))).toMatchObject({ state: "failed", error: expect.stringMatching(told) });
    expect(h.onError).toHaveBeenCalledTimes(1);
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(told) }));
    expect(h.store.remove).not.toHaveBeenCalled();
  });

  it("stops automatic attempts until the guest has signed in again", async () => {
    const h = await expired();
    await after(3 * HOUR);
    await h.sender.wake();
    await settle();
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(1);

    h.sessionApi.presignFinal.mockReset();
    await h.sender.wake({ signedIn: true });
    await settle();
    expect(h.recordings.size).toBe(0);
  });

  it("can still be retried by hand", async () => {
    const h = await expired();
    await expect(h.sender.send(uuid(1))).rejects.toThrow(/fresh invite/);
    h.sessionApi.presignFinal.mockReset();
    await h.sender.send(uuid(1));
    expect(h.recordings.size).toBe(0);
  });
});

describe("a recording the studio refuses", () => {
  it.each([403, 404])("is kept and not sent again by itself after a %s, and the guest is told", async (status) => {
    const h = sending([retained(1)]);
    h.sessionApi.presignFinal.mockRejectedValue(refusal(status));
    await h.sender.start();
    await after(3 * HOUR);
    await h.sender.wake();
    await settle();
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(1);
    const told = /studio did not accept this recording.*kept on this phone.*not sent again automatically/i;
    expect(h.recordings.get(uuid(1))).toMatchObject({
      state: "failed", refused: true, error: expect.stringMatching(told),
    });
    expect(h.onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(told) }));
    expect(h.store.remove).not.toHaveBeenCalled();
  });

  it("stays refused after the app is opened again", async () => {
    const h = await started([retained(1, { state: "failed", refused: true, error: "The studio did not accept" })]);
    await after(3 * HOUR);
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(1))).toMatchObject({ refused: true });
  });

  it("can still be retried by hand, and is sent if the studio accepts it then", async () => {
    const h = await started([retained(1, { state: "failed", refused: true, error: "The studio did not accept" })]);
    h.sessionApi.presignFinal.mockRejectedValueOnce(refusal(403));
    await expect(h.sender.send(uuid(1))).rejects.toThrow(/did not accept/);
    expect(h.recordings.get(uuid(1))).toMatchObject({ refused: true });
    await h.sender.send(uuid(1));
    expect(h.recordings.size).toBe(0);
  });

  it("is retried by itself again once a retry by hand fails only because the phone is offline", async () => {
    const h = await started([retained(1, { state: "failed", refused: true, error: "The studio did not accept" })]);
    h.sessionApi.presignFinal.mockRejectedValueOnce(offline());
    await expect(h.sender.send(uuid(1))).rejects.toThrow("Network request failed");
    expect(h.recordings.get(uuid(1))?.refused).toBeUndefined();
    await after(5000);
    expect(h.recordings.size).toBe(0);
  });

  it("is kept and refused when the studio rejects the confirmation after the upload", async () => {
    const h = sending([retained(1)]);
    h.sessionApi.completeRecording.mockRejectedValue(refusal(409));
    await h.sender.start();
    await after(3 * HOUR);
    expect(h.recordings.get(uuid(1))).toMatchObject({ state: "failed", refused: true });
    // The studio could not use the uploaded file, so a retry sends it again.
    expect(h.recordings.get(uuid(1))?.finalUploaded).toBeUndefined();
    expect(h.sessionApi.completeRecording).toHaveBeenCalledTimes(1);
    expect(h.store.remove).not.toHaveBeenCalled();
  });
});

describe("an upload whose response was lost, after which the studio refuses a new upload link", () => {
  // Storage accepted the file, the phone never heard, and server recovery then
  // completed the segment: asking for another upload link gets a 409.
  async function lostResponse(): Promise<Harness> {
    const h = sending([retained(1)]);
    h.uploadFile.mockRejectedValueOnce(new TypeError("response lost"));
    await h.sender.start();
    await settle();
    expect(h.recordings.get(uuid(1))?.finalUploaded).toBeUndefined();
    h.sessionApi.presignFinal.mockRejectedValue(refusal(409));
    await after(5000);
    return h;
  }

  it("keeps the copy and tells the guest the studio may already have the recording", async () => {
    const h = await lostResponse();
    const told = /already complete or closed.*may already have.*ask the host.*kept on this phone/i;
    expect(h.recordings.get(uuid(1))).toMatchObject({
      state: "failed", refused: true, error: expect.stringMatching(told),
    });
    expect(h.store.remove).not.toHaveBeenCalled();
    expect(h.onError).toHaveBeenLastCalledWith(expect.objectContaining({ message: expect.stringMatching(told) }));
  });

  it("does not ask the studio to mark complete a recording it has not seen arrive", async () => {
    // The same 409 is given when the take was completed without this
    // recording. Completion is then confirmed for the take, not for this
    // audio, so asking for it could delete the only copy.
    const h = await lostResponse();
    expect(h.sessionApi.completeRecording).not.toHaveBeenCalled();
  });

  it("makes no further automatic attempts, and still lets the guest retry", async () => {
    const h = await lostResponse();
    await after(3 * HOUR);
    await h.sender.wake();
    await settle();
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(2);
    await expect(h.sender.send(uuid(1))).rejects.toThrow(/may already have/);
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(3);
    expect(h.recordings.has(uuid(1))).toBe(true);
  });
});

describe("a recording that belongs to another server", () => {
  function foreign() {
    const recording = retained(1);
    recording.identity.origin = otherOrigin;
    return recording;
  }

  it("waits, without using up attempts, and tells the guest which server to join", async () => {
    const h = await started([foreign()]);
    await after(3 * HOUR);
    await h.sender.wake();
    await settle();
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    expect(h.sessionApi.reportStatus).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(1))).toEqual(foreign());
    expect(h.onError).not.toHaveBeenCalled();
    expect(h.sender.describe(foreign())).toMatchObject({
      canSend: false, canDiscard: true,
      note: expect.stringMatching(/https:\/\/other\.example.*join a session on that server again.*will be sent/i),
    });
  });

  it("is not sent to the wrong server when the guest asks", async () => {
    const h = await started([foreign()]);
    await expect(h.sender.send(uuid(1))).rejects.toThrow(/different API origin.*join a session on that server again/i);
    expect(h.sessionApi.presignFinal).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(1))).toEqual(foreign());
  });

  it("is sent once the phone is set up for that server again", async () => {
    const h = await started([foreign(), retained(2)]);
    expect(h.recordings.has(uuid(2))).toBe(false);
    h.sessionApi.presignFinal.mockClear();
    h.server.api = { ...h.sessionApi, origin: otherOrigin };
    await h.sender.wake();
    await settle();
    expect(h.sessionApi.presignFinal).toHaveBeenCalledExactlyOnceWith(foreign().identity);
    expect(h.recordings.size).toBe(0);
  });

  it("waits when no server has been set up at all", async () => {
    const h = sending([retained(1)]);
    h.server.api = null;
    await h.sender.start();
    await after(HOUR);
    expect(h.recordings.get(uuid(1))).toEqual(retained(1));
    h.server.api = h.sessionApi;
    await h.sender.wake();
    await settle();
    expect(h.recordings.size).toBe(0);
  });
});

describe("the recording being captured right now", () => {
  function capturing(): Harness {
    const h = sending([retained(1, { state: "recording", durationMs: undefined }), retained(2)]);
    h.live.capture = { id: uuid(1), takeId: "take-1" };
    return h;
  }

  it("is not recovered or sent by the sender, while other recordings are", async () => {
    const h = capturing();
    await h.sender.start();
    await after(HOUR);
    await h.sender.wake();
    await h.sender.recover();
    await settle();
    expect(h.recorder.recover).not.toHaveBeenCalled();
    expect(h.recordings.get(uuid(1))).toEqual(retained(1, { state: "recording", durationMs: undefined }));
    expect(h.recordings.has(uuid(2))).toBe(false);
    expect(h.uploadFile).toHaveBeenCalledExactlyOnceWith(uuid(2), expect.any(String));
  });

  it("cannot be sent or discarded by hand", async () => {
    const h = capturing();
    await expect(h.sender.send(uuid(1))).rejects.toThrow(/active/);
    await expect(h.sender.discard(uuid(1))).rejects.toThrow(/active/);
    expect(h.recordings.get(uuid(1))).toEqual(retained(1, { state: "recording", durationMs: undefined }));
    expect(h.sender.describe(h.recordings.get(uuid(1))!)).toMatchObject({ canSend: false, canDiscard: false });
  });

  it("is not reported complete because an earlier part of the same take was sent", async () => {
    const h = capturing();
    await h.sender.start();
    await settle();
    expect(h.recordings.has(uuid(2))).toBe(false);
    expect(h.sessionApi.reportStatus).not.toHaveBeenCalled();
  });
});

describe("observers", () => {
  it("that throw cannot stop a recording from being sent or tried again", async () => {
    const h = sending([retained(1)]);
    h.onChange.mockImplementation(() => { throw new Error("screen is gone"); });
    h.onError.mockImplementation(() => { throw new Error("screen is gone"); });
    h.sessionApi.presignFinal.mockRejectedValueOnce(offline());
    await h.sender.start();
    await settle();
    expect(h.onError).toHaveBeenCalled();
    await after(5000);
    expect(h.recordings.size).toBe(0);
    expect(h.onChange).toHaveBeenCalled();
  });

  it("are told when a recording starts being sent and when it is settled", async () => {
    const h = sending([retained(1)]);
    const upload = deferred<void>();
    h.uploadFile.mockReturnValueOnce(upload.promise);
    await h.sender.start();
    await settle();
    h.onChange.mockClear();
    upload.resolve();
    await settle();
    expect(h.onChange).toHaveBeenCalled();
    expect(h.sender.inFlight.size).toBe(0);
  });
});

describe("discarding", () => {
  it("is refused while the recording is being sent", async () => {
    const h = sending([retained(1)]);
    const upload = deferred<void>();
    h.uploadFile.mockReturnValueOnce(upload.promise);
    await h.sender.start();
    await settle();
    await expect(h.sender.discard(uuid(1))).rejects.toThrow(/being sent/);
    expect(h.store.remove).not.toHaveBeenCalled();
    upload.resolve();
    await settle();
    expect(h.recordings.size).toBe(0);
  });

  it("removes only that recording and cancels its next automatic attempt", async () => {
    const h = sending([retained(1), retained(2, { state: "failed", interrupted: true })]);
    h.sessionApi.presignFinal.mockRejectedValue(offline());
    await h.sender.start();
    await settle();
    await h.sender.discard(uuid(1));
    expect(h.store.remove).toHaveBeenCalledExactlyOnceWith(uuid(1));
    expect(h.recordings.has(uuid(2))).toBe(true);
    await after(HOUR);
    expect(h.sessionApi.presignFinal).toHaveBeenCalledTimes(1);
  });
});

describe("what the guest is shown for a recording", () => {
  it("says it is being sent, and offers neither retry nor discard meanwhile", async () => {
    const h = sending([retained(1)]);
    const upload = deferred<void>();
    h.uploadFile.mockReturnValueOnce(upload.promise);
    await h.sender.start();
    await settle();
    expect(h.sender.describe(h.recordings.get(uuid(1))!)).toMatchObject({
      sending: true, canSend: false, canDiscard: false, note: expect.stringMatching(/sending/i),
    });
    upload.resolve();
    await settle();
  });

  it("says it will be tried again, then that automatic attempts have stopped", async () => {
    const h = sending([retained(1)]);
    h.sessionApi.presignFinal.mockRejectedValue(offline());
    await h.sender.start();
    await settle();
    expect(h.sender.describe(h.recordings.get(uuid(1))!)).toMatchObject({
      sending: false, canSend: true, canDiscard: true, note: expect.stringMatching(/try again automatically/i),
    });
    await after(3 * HOUR);
    expect(h.sender.describe(h.recordings.get(uuid(1))!)).toMatchObject({
      canSend: true, note: expect.stringMatching(/automatic attempts have stopped.*retry/i),
    });
  });

  it("says a cut-short recording is only sent when the guest asks", async () => {
    const h = await started([retained(1, { state: "recording", durationMs: undefined })]);
    expect(h.sender.describe(h.recordings.get(uuid(1))!)).toMatchObject({
      canSend: true, canDiscard: true, note: expect.stringMatching(/cut short.*only sent when you press retry/i),
    });
  });

  it("offers no retry for a recording with no readable audio", async () => {
    const h = sending([retained(1, { state: "recording", durationMs: undefined })]);
    h.recorder.recover.mockRejectedValue(new Error("No captured microphone samples are available"));
    await h.sender.start();
    await settle();
    expect(h.sender.describe(h.recordings.get(uuid(1))!)).toMatchObject({ canSend: false, canDiscard: true });
  });
});
