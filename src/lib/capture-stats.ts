// Per-recording-slot capture statistics (issue #142): how long the recorder
// captured on the monotonic clock, and how far its encoded media timeline
// drifted from that clock while it ran. Measurement only — the recorded audio
// is never touched.

import { DriftEstimator } from "@/lib/drift";
import { WebmTimelineReader } from "@/lib/webm-timeline";

/** What the browser reports with a segment's completion. */
export type CaptureStats = {
  /**
   * performance.now() time from the recorder starting to stop being
   * requested, in ms. Monotonic: unaffected by wall-clock adjustments.
   */
  captureWallDurationMs: number | null;
  /**
   * Drift fitted over chunk arrivals. See DriftEstimate.driftPpm: negative
   * means the recording runs short.
   */
  driftPpm: number | null;
  /**
   * Uncertainty of driftPpm, in ppm: the fit's standard error combined with
   * its full disagreement with driftEndpointPpm. Null when there is no
   * endpoint figure to check the fit against.
   */
  driftStdErrPpm: number | null;
  /** Recorder chunks the drift fit used. */
  driftSampleCount: number;
  /** Capture time the drift fit spans, in ms. */
  driftSpanMs: number;
  /**
   * Independent cross-check: total media captured against total capture time,
   * in ppm. Coarse on short takes, but blind to chunk-delivery latency, which
   * the fit is not.
   */
  driftEndpointPpm: number | null;
  recorderUserAgent: string | null;
};

/** Sanitized capture stats as persisted on a TrackSegment. */
export type StoredCaptureStats = {
  captureWallDurationMs: number | null;
  driftPpm: number | null;
  driftStdErrPpm: number | null;
  driftSampleCount: number | null;
  driftSpanMs: number | null;
  driftEndpointPpm: number | null;
  recorderUserAgent: string | null;
};

// Reading a chunk's bytes takes milliseconds; this only bounds a read that
// has hung.
const FINISH_TIMEOUT_MS = 3_000;

/**
 * Watches one recorder: stamps each chunk's arrival on the monotonic clock and
 * reads how much media time the recorder had encoded by then.
 *
 * Arrival times alone cannot tell a slow media clock from chunks that are
 * delivered ever later. The total media captured by stop can: it does not
 * depend on when chunks arrived. The fit is therefore cross-checked against
 * that total, and their disagreement counts in full towards its uncertainty.
 *
 * Nothing here can fail a recording. Chunks are read on a private promise
 * chain, and any error only costs the drift figure.
 */
export class CaptureMeter {
  private readonly now: () => number;
  private readonly userAgent: string | null;
  private readonly reader = new WebmTimelineReader();
  private readonly estimator = new DriftEstimator();
  private queue: Promise<void> = Promise.resolve();
  private startedAt: number | null = null;
  private stopRequestedAt: number | null = null;
  private broken = false;
  private latestMediaMs: number | null = null;
  // Timestamp of the first packet. Media timelines need not start at zero,
  // and that offset is not captured audio.
  private mediaStartMs = 0;

  private readonly finishTimeoutMs: number;

  constructor(options: {
    now: () => number;
    userAgent?: string | null;
    /** How long finish() waits for chunks still being read. */
    finishTimeoutMs?: number;
  }) {
    this.now = options.now;
    this.userAgent = options.userAgent ?? null;
    this.finishTimeoutMs = options.finishTimeoutMs ?? FINISH_TIMEOUT_MS;
  }

  /** Call as soon as the recorder has started. */
  markStarted(): void {
    this.startedAt ??= this.now();
  }

  /** Call immediately before asking the recorder to stop. */
  markStopRequested(): void {
    this.stopRequestedAt ??= this.now();
  }

  /** Feed one recorder chunk, at the moment it is delivered. */
  observeChunk(chunk: Blob): void {
    if (this.broken) return;
    const wallMs = this.arrivalWallMs();
    this.enqueue(async () => {
      this.reader.push(new Uint8Array(await chunk.arrayBuffer()));
      if (this.reader.invalid) {
        this.broken = true;
        return;
      }
      const timeline = this.reader.snapshot();
      this.mediaStartMs = timeline.firstPacketPtsMs ?? 0;
      this.record(wallMs, timeline.mediaEndMs);
    });
  }

  /**
   * Feed the media time captured so far directly, at the moment it becomes
   * known. observeChunk does this from the chunk's bytes.
   */
  observeMediaTime(mediaMs: number): void {
    if (this.broken) return;
    const wallMs = this.arrivalWallMs();
    this.enqueue(async () => this.record(wallMs, mediaMs));
  }

  async finish(): Promise<CaptureStats> {
    // The upload's completion waits on this, and measurement is optional: a
    // chunk read that never settles must cost the drift figures, not the
    // completion.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      this.queue.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), this.finishTimeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (timedOut) this.broken = true;
    const captureWallMs =
      this.startedAt === null
        ? null
        : (this.stopRequestedAt ?? this.now()) - this.startedAt;
    const drift = this.estimator.estimate();

    let driftEndpointPpm: number | null = null;
    let driftStdErrPpm = drift.driftStdErrPpm;
    // The total is only known if the chunk stream ended on a whole element.
    // A stream cut off inside a packet gives a prefix, not a total.
    const totalKnown = !this.broken && this.reader.atStreamBoundary;
    if (totalKnown && captureWallMs !== null && captureWallMs > 0 && this.latestMediaMs !== null) {
      const capturedMediaMs = this.latestMediaMs - this.mediaStartMs;
      driftEndpointPpm = ((capturedMediaMs - captureWallMs) / captureWallMs) * 1e6;
      if (drift.driftPpm !== null && driftStdErrPpm !== null) {
        // The whole disagreement counts. Start/stop latency can explain a
        // gap between the two figures, but it cannot say which of them is
        // right — so on a short take, where that latency is a large share of
        // the capture, neither can be acted on.
        driftStdErrPpm = Math.hypot(
          driftStdErrPpm,
          drift.driftPpm - driftEndpointPpm,
        );
      }
    } else {
      // Nothing corroborates the fit, so it gets no error bar to be judged by.
      driftStdErrPpm = null;
    }

    return {
      captureWallDurationMs: captureWallMs === null ? null : Math.round(captureWallMs),
      driftPpm: this.broken ? null : drift.driftPpm,
      driftStdErrPpm: this.broken ? null : driftStdErrPpm,
      driftSampleCount: this.broken ? 0 : drift.sampleCount,
      driftSpanMs: this.broken ? 0 : Math.round(drift.spanMs),
      driftEndpointPpm,
      recorderUserAgent: this.userAgent,
    };
  }

  /**
   * Arrival time usable as a drift observation, or null. A chunk delivered
   * after stop was requested is the recorder's final flush: it can arrive
   * long after its audio was captured, so its arrival time is not an
   * observation of the media clock. Its media time still counts.
   */
  private arrivalWallMs(): number | null {
    return this.startedAt !== null && this.stopRequestedAt === null
      ? this.now() - this.startedAt
      : null;
  }

  private enqueue(step: () => Promise<void>): void {
    this.queue = this.queue
      .then(async () => {
        if (!this.broken) await step();
      })
      .catch(() => {
        this.broken = true;
      });
  }

  private record(wallMs: number | null, mediaMs: number | null): void {
    // Only a chunk that completed at least one new packet moved the media
    // clock. One that carried metadata or part of a block leaves the old
    // media time standing; pairing that with a new arrival time would be a
    // false observation.
    if (mediaMs === null || !Number.isFinite(mediaMs)) return;
    if (this.latestMediaMs !== null && mediaMs <= this.latestMediaMs) return;
    this.latestMediaMs = mediaMs;
    if (wallMs !== null) this.estimator.add(wallMs, mediaMs);
  }
}

/**
 * The stored figures that describe one particular file: the browser's own
 * upload of the segment. The server-measured duration and encoder were read
 * from it, and the drift fit describes the capture that produced it. When the
 * segment's audio comes from a different file — a source recovery stitched
 * from chunk parts, possibly with gaps — none of them apply, and they are
 * cleared with this. Figures about the recorder itself (capture duration,
 * user agent) stay.
 */
export const SOURCE_BOUND_FIGURES_CLEARED = {
  encodedMediaDurationMs: null,
  encoderFamily: null,
  driftPpm: null,
  driftStdErrPpm: null,
  driftSampleCount: null,
  driftSpanMs: null,
  driftEndpointPpm: null,
} as const;

const MAX_CAPTURE_MS = 7 * 24 * 60 * 60 * 1000;
// Real sample-clock drift is tens to hundreds of ppm. Anything past 5% is a
// measurement failure, not drift.
const MAX_DRIFT_PPM = 50_000;
const MAX_SAMPLE_COUNT = 10_000_000;
const MAX_USER_AGENT_LENGTH = 512;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function boundedInt(value: unknown, max: number, round: boolean): number | null {
  const number = finiteNumber(value);
  if (number === null || number < 0 || number > max) return null;
  if (round) return Math.round(number);
  return Number.isInteger(number) ? number : null;
}

/**
 * Validates a client-supplied capture stats report for persistence. Each
 * field stands alone: a malformed one is stored as null without discarding
 * the rest. Returns null when there is no report at all.
 */
export function sanitizeCaptureStats(input: unknown): StoredCaptureStats | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }
  const report = input as Record<string, unknown>;

  let driftPpm = finiteNumber(report.driftPpm);
  if (driftPpm !== null && Math.abs(driftPpm) > MAX_DRIFT_PPM) driftPpm = null;
  let driftStdErrPpm = finiteNumber(report.driftStdErrPpm);
  if (driftPpm === null || (driftStdErrPpm !== null && driftStdErrPpm < 0)) {
    driftStdErrPpm = null;
  }

  let driftEndpointPpm = finiteNumber(report.driftEndpointPpm);
  if (driftEndpointPpm !== null && Math.abs(driftEndpointPpm) > MAX_DRIFT_PPM) {
    driftEndpointPpm = null;
  }

  // Control characters have no place in a user agent, and PostgreSQL rejects
  // NUL in text outright — which would fail the whole completion.
  const userAgent =
    typeof report.recorderUserAgent === "string"
      ? report.recorderUserAgent
          .replace(/[\u0000-\u001f\u007f]/g, "")
          .trim()
          .slice(0, MAX_USER_AGENT_LENGTH)
      : "";

  return {
    captureWallDurationMs: boundedInt(report.captureWallDurationMs, MAX_CAPTURE_MS, true),
    driftPpm,
    driftStdErrPpm,
    driftSampleCount: boundedInt(report.driftSampleCount, MAX_SAMPLE_COUNT, false),
    driftSpanMs: boundedInt(report.driftSpanMs, MAX_CAPTURE_MS, true),
    driftEndpointPpm,
    recorderUserAgent: userAgent.length > 0 ? userAgent : null,
  };
}
