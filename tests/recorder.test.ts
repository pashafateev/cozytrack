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
    this.mimeType = options?.mimeType ?? "audio/webm;codecs=opus";
    FakeMediaRecorder.instances.push(this);
  }

  start(timeSlice?: number): void {
    this.timeSlice = timeSlice;
    this.state = "recording";
  }

  stop(): void {
    if (this.state === "inactive") return;
    this.state = "inactive";
    setTimeout(() => {
      this.emitData(FakeMediaRecorder.finalData);
      this.emit("stop");
    }, FakeMediaRecorder.finalDataDelayMs);
  }

  emitData(text: string): void {
    const event = new Event("dataavailable");
    Object.defineProperty(event, "data", {
      value: new Blob([text], { type: this.mimeType }),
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
});
