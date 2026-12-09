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
  /** See DriftEstimate.driftPpm: negative means the recording runs short. */
  driftPpm: number | null;
  /** Standard error of driftPpm, in ppm. */
  driftStdErrPpm: number | null;
  /** Recorder chunks the drift fit used. */
  driftSampleCount: number;
  /** Capture time the drift fit spans, in ms. */
  driftSpanMs: number;
  recorderUserAgent: string | null;
};

/** Sanitized capture stats as persisted on a TrackSegment. */
export type StoredCaptureStats = {
  captureWallDurationMs: number | null;
  driftPpm: number | null;
  driftStdErrPpm: number | null;
  driftSampleCount: number | null;
  driftSpanMs: number | null;
  recorderUserAgent: string | null;
};

/**
 * Watches one recorder: stamps each chunk's arrival on the monotonic clock and
 * reads how much media time the recorder had encoded by then.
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
  private lastObservedMediaMs: number | null = null;

  constructor(options: { now: () => number; userAgent?: string | null }) {
    this.now = options.now;
    this.userAgent = options.userAgent ?? null;
  }

  /** Call as soon as the recorder has started. */
  markStarted(): void {
    this.startedAt ??= this.now();
  }

  /** Call immediately before asking the recorder to stop. */
  markStopRequested(): void {
    this.stopRequestedAt ??= this.now();
  }

  observeChunk(chunk: Blob): void {
    if (this.broken) return;
    // A chunk delivered after stop was requested is the recorder's final
    // flush. It can arrive long after its audio was captured, so its arrival
    // time is not an observation of the media clock. Every chunk is still
    // read, timed or not, to keep the reader's position in the stream.
    const wallMs =
      this.startedAt !== null && this.stopRequestedAt === null
        ? this.now() - this.startedAt
        : null;
    this.queue = this.queue
      .then(async () => {
        if (this.broken) return;
        this.reader.push(new Uint8Array(await chunk.arrayBuffer()));
        if (this.reader.invalid) {
          this.broken = true;
          return;
        }
        const mediaMs = this.reader.snapshot().mediaEndMs;
        // Only a chunk that completed at least one new packet moved the media
        // clock. One that carried metadata or part of a block leaves the old
        // media time standing; pairing that with a new arrival time would be
        // a false observation.
        const advanced =
          mediaMs !== null &&
          (this.lastObservedMediaMs === null || mediaMs > this.lastObservedMediaMs);
        if (!advanced) return;
        this.lastObservedMediaMs = mediaMs;
        if (wallMs !== null) this.estimator.add(wallMs, mediaMs);
      })
      .catch(() => {
        this.broken = true;
      });
  }

  async finish(): Promise<CaptureStats> {
    await this.queue;
    const captureWallDurationMs =
      this.startedAt === null
        ? null
        : Math.round((this.stopRequestedAt ?? this.now()) - this.startedAt);
    const drift = this.estimator.estimate();
    return {
      captureWallDurationMs,
      driftPpm: this.broken ? null : drift.driftPpm,
      driftStdErrPpm: this.broken ? null : drift.driftStdErrPpm,
      driftSampleCount: this.broken ? 0 : drift.sampleCount,
      driftSpanMs: this.broken ? 0 : Math.round(drift.spanMs),
      recorderUserAgent: this.userAgent,
    };
  }
}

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

  const userAgent =
    typeof report.recorderUserAgent === "string"
      ? report.recorderUserAgent.trim().slice(0, MAX_USER_AGENT_LENGTH)
      : "";

  return {
    captureWallDurationMs: boundedInt(report.captureWallDurationMs, MAX_CAPTURE_MS, true),
    driftPpm,
    driftStdErrPpm,
    driftSampleCount: boundedInt(report.driftSampleCount, MAX_SAMPLE_COUNT, false),
    driftSpanMs: boundedInt(report.driftSpanMs, MAX_CAPTURE_MS, true),
    recorderUserAgent: userAgent.length > 0 ? userAgent : null,
  };
}
