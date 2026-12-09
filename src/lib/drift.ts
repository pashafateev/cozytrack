// Sample-clock drift estimation (issue #142). Measurement only: nothing here
// resamples or alters audio.
//
// An observation pairs two clocks at one instant of a recording:
//   wallMs  — elapsed performance.now() time since capture started
//   mediaMs — encoded media time captured so far (the recorder's own timeline)
//
// Drift is the slope of (mediaMs - wallMs) against wallMs, fitted by least
// squares over every observation. A fit, unlike end-minus-start, is immune to
// the constant start-up offset between the two clocks and averages out the
// per-chunk delivery jitter.

export type DriftObservation = { wallMs: number; mediaMs: number };

export type DriftEstimate = {
  /**
   * Parts per million by which the media clock runs fast (positive) or slow
   * (negative) against wall time. -520 means the recording comes out 520 ppm
   * short: about 31 ms lost per minute. Null with fewer than 3 observations.
   */
  driftPpm: number | null;
  /**
   * Standard error of driftPpm, in ppm: the confidence figure. It shrinks with
   * take length and grows with chunk-delivery jitter. Null when driftPpm is.
   */
  driftStdErrPpm: number | null;
  /** Observations used in the fit. */
  sampleCount: number;
  /** Wall time between the first and last observation, in ms. */
  spanMs: number;
};

const MIN_OBSERVATIONS = 3;

/** Online least-squares fit; O(1) memory however long the take runs. */
export class DriftEstimator {
  private n = 0;
  private meanX = 0;
  private meanD = 0;
  private sxx = 0;
  private sxd = 0;
  private sdd = 0;
  private firstX = 0;
  private lastX = 0;

  add(wallMs: number, mediaMs: number): void {
    if (!Number.isFinite(wallMs) || !Number.isFinite(mediaMs)) return;
    // Fitting the difference keeps the sums small: the slope of interest is a
    // few hundred millionths, far below the precision left in raw products of
    // millisecond counts over an hour-long take.
    const d = mediaMs - wallMs;
    if (this.n === 0) this.firstX = wallMs;
    this.lastX = wallMs;
    this.n += 1;
    const dx = wallMs - this.meanX;
    const dd = d - this.meanD;
    this.meanX += dx / this.n;
    this.meanD += dd / this.n;
    this.sxx += dx * (wallMs - this.meanX);
    this.sxd += dx * (d - this.meanD);
    this.sdd += dd * (d - this.meanD);
  }

  estimate(): DriftEstimate {
    const spanMs = this.n > 0 ? this.lastX - this.firstX : 0;
    if (this.n < MIN_OBSERVATIONS || this.sxx <= 0) {
      return {
        driftPpm: null,
        driftStdErrPpm: null,
        sampleCount: this.n,
        spanMs,
      };
    }
    const slope = this.sxd / this.sxx;
    const residual = Math.max(0, this.sdd - slope * this.sxd);
    const stdErr = Math.sqrt(residual / (this.n - 2) / this.sxx);
    return {
      driftPpm: slope * 1e6,
      driftStdErrPpm: stdErr * 1e6,
      sampleCount: this.n,
      spanMs,
    };
  }
}

export function estimateDrift(observations: DriftObservation[]): DriftEstimate {
  const estimator = new DriftEstimator();
  for (const { wallMs, mediaMs } of observations) {
    estimator.add(wallMs, mediaMs);
  }
  return estimator.estimate();
}
