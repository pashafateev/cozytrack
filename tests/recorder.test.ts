import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CozyRecorder } from "@/lib/recorder";

// A MediaRecorder stand-in that follows the spec's stop sequence: stop() flips
// the state at once, then the final `dataavailable` and the `stop` event are
// delivered later, in that order. `finalDataDelayMs` controls how much later.
class FakeMediaRecorder {
  private listeners = new Map<string, Set<(event: Event) => void>>();
  static instances: FakeMediaRecorder[] = [];
  static finalDataDelayMs = 0;
  static finalData = "tail";
  static neverFiresStop = false;
  // Some browsers report the chosen container only once recording starts.
  static mimeTypeBeforeStart: string | null = null;
  static chunkMimeType: string | null = null;
  static isTypeSupported(): boolean {
    return true;
  }

  state: "inactive" | "recording" | "paused" = "inactive";
  mimeType: string;
  ondataavailable: ((event: Event) => void) | null = null;
  onstop: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onstart: ((event: Event) => void) | null = null;
  onpause: ((event: Event) => void) | null = null;
  onresume: ((event: Event) => void) | null = null;
  timeSlice: number | undefined;

  constructor(
    readonly stream: MediaStream,
    options?: { mimeType?: string },
  ) {
    this.mimeType =
      FakeMediaRecorder.mimeTypeBeforeStart ??
      options?.mimeType ??
      "audio/webm;codecs=opus";
    FakeMediaRecorder.instances.push(this);
  }

  start(timeSlice?: number): void {
    this.timeSlice = timeSlice;
    this.state = "recording";
  }

  stop(): void {
    if (this.state === "inactive") return;
    this.state = "inactive";
    if (FakeMediaRecorder.neverFiresStop) return;
    setTimeout(() => {
      this.emitData(FakeMediaRecorder.finalData);
      this.emit("stop");
    }, FakeMediaRecorder.finalDataDelayMs);
  }

  emitData(text: string): void {
    const event = new Event("dataavailable");
    Object.defineProperty(event, "data", {
      value: new Blob([text], {
        type: FakeMediaRecorder.chunkMimeType ?? this.mimeType,
      }),
    });
    this.deliver(event);
  }

  emit(type: "stop" | "error"): void {
    this.deliver(new Event(type));
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  // Serves both `on<type>` properties and addEventListener, so the test does
  // not care which one the recorder under test uses.
  private deliver(event: Event): void {
    const handler = (this as unknown as Record<string, unknown>)[`on${event.type}`];
    if (typeof handler === "function") handler.call(this, event);
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
  }
}

function fakeStream(): MediaStream {
  return {
    getTracks: () => [],
    getAudioTracks: () => [],
    getVideoTracks: () => [],
  } as unknown as MediaStream;
}

describe("CozyRecorder", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeMediaRecorder.instances = [];
    FakeMediaRecorder.finalDataDelayMs = 0;
    FakeMediaRecorder.finalData = "tail";
    FakeMediaRecorder.neverFiresStop = false;
    FakeMediaRecorder.mimeTypeBeforeStart = null;
    FakeMediaRecorder.chunkMimeType = null;
    vi.stubGlobal("MediaRecorder", FakeMediaRecorder);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("includes a final chunk that arrives 1 s after stop() in the final blob", async () => {
    FakeMediaRecorder.finalDataDelayMs = 1000;
    const recorder = new CozyRecorder(fakeStream());
    const chunks: string[] = [];
    recorder.onChunk((chunk) => {
      void chunk.text().then((text) => chunks.push(text));
    });
    await recorder.start(5000);
    const native = FakeMediaRecorder.instances[0];
    native.emitData("head-");

    const stopped = recorder.stop();
    await vi.advanceTimersByTimeAsync(1000);
    const blob = await stopped;

    expect(await blob.text()).toBe("head-tail");
    expect(chunks).toEqual(["head-", "tail"]);
  });

  it("does not resolve stop() before the recorder's stop event", async () => {
    FakeMediaRecorder.finalDataDelayMs = 1000;
    const recorder = new CozyRecorder(fakeStream());
    await recorder.start(5000);

    let settled = false;
    const stopped = recorder.stop().then((blob) => {
      settled = true;
      return blob;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await stopped;
    expect(settled).toBe(true);
  });

  it("resolves stop() with everything captured when the recorder already ended on its own", async () => {
    const recorder = new CozyRecorder(fakeStream());
    await recorder.start(5000);
    const native = FakeMediaRecorder.instances[0];
    native.emitData("head-");
    // e.g. the input track ended: the browser stops the recorder itself.
    native.stop();
    await vi.advanceTimersByTimeAsync(0);

    const blob = await recorder.stop();

    expect(await blob.text()).toBe("head-tail");
  });

  it("announces when the recorder ends on its own, but not on a requested stop", async () => {
    const ended = vi.fn();
    const selfEnding = new CozyRecorder(fakeStream());
    selfEnding.onEnded(ended);
    await selfEnding.start(5000);
    FakeMediaRecorder.instances[0].stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(ended).toHaveBeenCalledTimes(1);

    const requested = vi.fn();
    const stoppedByUser = new CozyRecorder(fakeStream());
    stoppedByUser.onEnded(requested);
    await stoppedByUser.start(5000);
    const stopping = stoppedByUser.stop();
    await vi.advanceTimersByTimeAsync(0);
    await stopping;
    expect(requested).not.toHaveBeenCalled();
  });

  it("rejects a stop that captured nothing", async () => {
    // The microphone ends before producing audio: only an empty chunk, then
    // stop. An empty recording must not be handed back as a take.
    FakeMediaRecorder.finalData = "";
    const recorder = new CozyRecorder(fakeStream());
    await recorder.start(5000);

    const outcome = recorder.stop().then(
      () => "resolved",
      (error: Error) => error.name,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(await outcome).toBe("NoRecordingDataError");

    // And again once the recorder is already over.
    await expect(recorder.stop()).rejects.toMatchObject({ name: "NoRecordingDataError" });
  });

  it("treats a recorder error before any audio as an empty capture", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    FakeMediaRecorder.finalData = "";
    const recorder = new CozyRecorder(fakeStream());
    await recorder.start(5000);
    const native = FakeMediaRecorder.instances[0];
    // error, an empty dataavailable, then stop: nothing was ever captured, so
    // there is nothing to recover and the slot must be concluded, not kept.
    native.emit("error");
    native.stop();
    await vi.advanceTimersByTimeAsync(0);

    await expect(recorder.stop()).rejects.toMatchObject({ name: "NoRecordingDataError" });
  });

  it("says why the recorder ended on its own", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const reasons: string[] = [];
    const trackEnded = new CozyRecorder(fakeStream());
    trackEnded.onEnded((reason) => reasons.push(reason));
    await trackEnded.start(5000);
    FakeMediaRecorder.instances[0].stop();
    await vi.advanceTimersByTimeAsync(0);

    const failed = new CozyRecorder(fakeStream());
    failed.onEnded((reason) => reasons.push(reason));
    await failed.start(5000);
    FakeMediaRecorder.instances[1].emit("error");
    FakeMediaRecorder.instances[1].stop();
    await vi.advanceTimersByTimeAsync(0);

    expect(reasons).toEqual(["ended", "error"]);
  });

  it("skips empty chunks", async () => {
    const recorder = new CozyRecorder(fakeStream());
    const indexes: number[] = [];
    recorder.onChunk((_chunk, index) => indexes.push(index));
    await recorder.start(5000);
    const native = FakeMediaRecorder.instances[0];
    native.emitData("");
    native.emitData("head-");

    const stopped = recorder.stop();
    await vi.advanceTimersByTimeAsync(0);

    expect(await (await stopped).text()).toBe("head-tail");
    expect(indexes).toEqual([0, 1]);
  });

  it("rejects stop() instead of hanging when the stop event never arrives", async () => {
    FakeMediaRecorder.neverFiresStop = true;
    const recorder = new CozyRecorder(fakeStream());
    await recorder.start(5000);

    const outcome = recorder.stop().then(
      () => "resolved",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(60_000);

    expect(await outcome).toMatch(/stop event/i);
  });

  it("rejects stop() after a recorder error, once the remaining data has been delivered", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const recorder = new CozyRecorder(fakeStream());
    const chunks: string[] = [];
    recorder.onChunk((chunk) => {
      void chunk.text().then((text) => chunks.push(text));
    });
    await recorder.start(5000);
    const native = FakeMediaRecorder.instances[0];
    native.emitData("head-");
    // The encoder fails mid-take: error, then the remaining data, then stop,
    // all before the user asks to stop.
    native.emit("error");
    native.stop();
    await vi.advanceTimersByTimeAsync(0);

    // A truncated take must not be published as a clean one: the slot has to
    // go down the recovery path, with every chunk already handed to it.
    await expect(recorder.stop()).rejects.toThrow(/recorder error/i);
    expect(chunks).toEqual(["head-", "tail"]);
  });

  it("rejects a pending stop() when the recorder errors while stopping", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    FakeMediaRecorder.finalDataDelayMs = 500;
    const recorder = new CozyRecorder(fakeStream());
    await recorder.start(5000);
    const native = FakeMediaRecorder.instances[0];

    const outcome = recorder.stop().then(
      () => "resolved",
      (error: Error) => error.message,
    );
    native.emit("error");
    await vi.advanceTimersByTimeAsync(500);

    expect(await outcome).toMatch(/recorder error/i);
  });

  it("labels the final blob with the container the recorder actually produced", async () => {
    // The requested WebM type is unsupported, and the browser only reveals
    // that it chose MP4 once data arrives.
    FakeMediaRecorder.mimeTypeBeforeStart = "";
    FakeMediaRecorder.chunkMimeType = "audio/mp4";
    const recorder = new CozyRecorder(fakeStream());
    await recorder.start(5000);
    FakeMediaRecorder.instances[0].emitData("head-");

    const stopped = recorder.stop();
    await vi.advanceTimersByTimeAsync(0);

    expect((await stopped).type).toBe("audio/mp4");
  });

  it("rejects stop() before start()", async () => {
    const recorder = new CozyRecorder(fakeStream());
    await expect(recorder.stop()).rejects.toThrow("Recorder not started");
  });
});
