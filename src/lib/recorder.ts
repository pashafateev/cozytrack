"use client";

export type ChunkCallback = (chunk: Blob, index: number) => void;

const DEFAULT_MIME_TYPE = "audio/webm;codecs=opus";
const FALLBACK_MIME_TYPE = "audio/webm";

/**
 * How long stop() waits for the MediaRecorder `stop` event before rejecting.
 * This is a failure path only: it never produces a recording. A rejected stop
 * leaves the uploaded chunks and the local backup in place for recovery, which
 * beats a studio that is stuck stopping forever.
 */
export const RECORDER_STOP_EVENT_TIMEOUT_MS = 30_000;

/** Why a recorder stopped without being asked to. */
export type RecorderEndReason = "ended" | "error";

/**
 * stop() rejects with this when the recorder produced no audio at all, e.g.
 * its input ended before the first data arrived. There is nothing to publish
 * and nothing to recover.
 */
export class NoRecordingDataError extends Error {
  constructor(cause?: Error) {
    super("No recording data was captured", cause ? { cause } : undefined);
    this.name = "NoRecordingDataError";
  }
}

type StopWaiter = {
  resolve: (blob: Blob) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * Thin wrapper around the native MediaRecorder.
 *
 * stop() resolves only after the recorder's `stop` event. By spec that event
 * is fired after the final `dataavailable`, so the final blob always contains
 * the tail of the take. Resolving any earlier (RecordRTC resolved on a fixed
 * 100 ms timer) drops up to one timeslice of audio — see issue #216.
 */
export class CozyRecorder {
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream;
  private chunkCallbacks: ChunkCallback[] = [];
  private endedCallbacks: Array<(reason: RecorderEndReason) => void> = [];
  private stopRequested = false;
  private chunkIndex = 0;
  private allChunks: Blob[] = [];
  private mimeType: string;
  private stopEventFired = false;
  private recorderError: Error | null = null;
  private stopWaiters: StopWaiter[] = [];

  constructor(
    stream: MediaStream,
    options?: { mimeType?: string; timeSlice?: number }
  ) {
    this.stream = stream;
    this.mimeType = options?.mimeType ?? DEFAULT_MIME_TYPE;
  }

  onChunk(callback: ChunkCallback): void {
    this.chunkCallbacks.push(callback);
  }

  /**
   * Called when the recorder stops without stop() having been asked for —
   * its input track ended, or it hit an error. Capture is over from then on,
   * however much later stop() is called.
   */
  onEnded(callback: (reason: RecorderEndReason) => void): void {
    this.endedCallbacks.push(callback);
  }

  async start(timeSlice = 5000): Promise<void> {
    if (typeof MediaRecorder === "undefined") {
      throw new Error("This browser does not support MediaRecorder");
    }

    this.chunkIndex = 0;
    this.allChunks = [];
    this.stopEventFired = false;
    this.stopRequested = false;
    this.recorderError = null;

    const recorder = this.createNativeRecorder();
    if (recorder.mimeType) this.mimeType = recorder.mimeType;

    recorder.addEventListener("dataavailable", (event) => {
      const data = (event as BlobEvent).data;
      if (!data || data.size === 0) return;
      // Some browsers only reveal the container they chose once data flows;
      // the first chunk is the authority on what was actually recorded.
      if (this.allChunks.length === 0 && data.type) this.mimeType = data.type;
      this.allChunks.push(data);
      const idx = this.chunkIndex++;
      for (const cb of this.chunkCallbacks) {
        cb(data, idx);
      }
    });
    recorder.addEventListener("error", (event) => {
      // By spec the recorder stops itself after an error: the remaining data
      // and the `stop` event still follow, so the chunk pipeline (uploads and
      // local backup) receives everything that was captured. The take is cut
      // short though, so stop() rejects rather than hand back a truncated
      // recording as if it were complete.
      const cause = (event as ErrorEvent).error ?? event;
      console.error("MediaRecorder error:", cause);
      this.recorderError ??= new Error("Recorder error ended the recording early", {
        cause,
      });
    });
    recorder.addEventListener("stop", () => {
      this.stopEventFired = true;
      if (!this.stopRequested) {
        const reason: RecorderEndReason = this.recorderError ? "error" : "ended";
        for (const cb of this.endedCallbacks) cb(reason);
      }
      const waiters = this.stopWaiters;
      this.stopWaiters = [];
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        this.settleStopped(waiter.resolve, waiter.reject);
      }
    });

    this.recorder = recorder;
    recorder.start(timeSlice);
  }

  stop(): Promise<Blob> {
    return new Promise((resolve, reject) => {
      const recorder = this.recorder;
      if (!recorder) {
        reject(new Error("Recorder not started"));
        return;
      }
      this.stopRequested = true;
      // The recorder already ended (input track ended, recorder error, or an
      // earlier stop()): everything it will ever emit has been collected.
      if (this.stopEventFired) {
        this.settleStopped(resolve, reject);
        return;
      }

      const waiter: StopWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.stopWaiters = this.stopWaiters.filter((w) => w !== waiter);
          reject(
            new Error(
              `MediaRecorder stop event did not arrive within ${RECORDER_STOP_EVENT_TIMEOUT_MS} ms`,
            ),
          );
        }, RECORDER_STOP_EVENT_TIMEOUT_MS),
      };
      this.stopWaiters.push(waiter);

      if (recorder.state !== "inactive") {
        try {
          recorder.stop();
        } catch (error) {
          clearTimeout(waiter.timer);
          this.stopWaiters = this.stopWaiters.filter((w) => w !== waiter);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
  }

  /** The outcome of a recorder whose `stop` event has fired. */
  private settleStopped(
    resolve: (blob: Blob) => void,
    reject: (error: Error) => void,
  ): void {
    // Checked first: with nothing captured there is nothing to recover,
    // whether the recorder merely ended or failed outright.
    if (this.allChunks.length === 0) {
      reject(new NoRecordingDataError(this.recorderError ?? undefined));
    } else if (this.recorderError) reject(this.recorderError);
    else resolve(this.getBlob());
  }

  getBlob(): Blob {
    return new Blob(this.allChunks, { type: this.mimeType });
  }

  private createNativeRecorder(): MediaRecorder {
    const supports = (type: string) =>
      typeof MediaRecorder.isTypeSupported !== "function" ||
      MediaRecorder.isTypeSupported(type);
    const mimeType = [this.mimeType, FALLBACK_MIME_TYPE].find(supports);
    if (mimeType) {
      try {
        return new MediaRecorder(this.stream, { mimeType });
      } catch (error) {
        console.warn("MediaRecorder rejected mimeType, using the default:", mimeType, error);
      }
    }
    return new MediaRecorder(this.stream);
  }
}
