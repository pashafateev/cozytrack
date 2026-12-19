import { describe, expect, it } from "vitest";
import { DriftEstimator, estimateDrift } from "@/lib/drift";

// Deterministic jitter so the tolerances below are stable.
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

/**
 * Observations as the recorder produces them: one per timeslice, pairing the
 * elapsed performance.now() time with the encoded media time captured so far.
 */
function observations(options: {
  takeMs: number;
  everyMs?: number;
  ppm: number;
  offsetMs?: number;
  jitterMs?: number;
}) {
  const random = seededRandom(7);
  const everyMs = options.everyMs ?? 5000;
  const out: Array<{ wallMs: number; mediaMs: number }> = [];
  for (let wallMs = everyMs; wallMs <= options.takeMs; wallMs += everyMs) {
    const jitter = ((random() * 2 - 1) * (options.jitterMs ?? 0));
    out.push({
      wallMs,
      mediaMs:
        wallMs * (1 + options.ppm / 1e6) - (options.offsetMs ?? 0) + jitter,
    });
  }
  return out;
}

describe("estimateDrift", () => {
  it("recovers an exact -520 ppm drift from noiseless observations", () => {
    const estimate = estimateDrift(
      observations({ takeMs: 77 * 60_000, ppm: -520, offsetMs: 40 }),
    );

    expect(estimate.driftPpm).toBeCloseTo(-520, 3);
    expect(estimate.driftStdErrPpm).toBeLessThan(0.001);
    expect(estimate.sampleCount).toBe(924);
    expect(estimate.spanMs).toBe(77 * 60_000 - 5000);
  });

  it("reports the 77-minute Safari case within 5 ppm despite chunk-delivery jitter", () => {
    const estimate = estimateDrift(
      observations({ takeMs: 77 * 60_000, ppm: -520, offsetMs: 40, jitterMs: 30 }),
    );

    expect(Math.abs(estimate.driftPpm! - -520)).toBeLessThan(5);
    expect(estimate.driftStdErrPpm!).toBeLessThan(2);
  });

  it("reports a clock running fast as positive ppm", () => {
    const estimate = estimateDrift(
      observations({ takeMs: 30 * 60_000, ppm: 120, jitterMs: 30 }),
    );

    expect(Math.abs(estimate.driftPpm! - 120)).toBeLessThan(5);
  });

  it("reports near-zero drift for a Chrome-like take", () => {
    const estimate = estimateDrift(
      observations({ takeMs: 25 * 60_000, ppm: -5, jitterMs: 30 }),
    );

    expect(Math.abs(estimate.driftPpm!)).toBeLessThan(15);
  });

  it("flags a short take as low confidence through a large standard error", () => {
    const short = estimateDrift(
      observations({ takeMs: 30_000, ppm: -520, jitterMs: 30 }),
    );
    const long = estimateDrift(
      observations({ takeMs: 60 * 60_000, ppm: -520, jitterMs: 30 }),
    );

    expect(short.sampleCount).toBe(6);
    expect(short.driftStdErrPpm!).toBeGreaterThan(200);
    expect(long.driftStdErrPpm!).toBeLessThan(short.driftStdErrPpm! / 100);
  });

  it("reports no drift figure from fewer than three observations", () => {
    expect(estimateDrift([])).toEqual({
      driftPpm: null,
      driftStdErrPpm: null,
      sampleCount: 0,
      spanMs: 0,
    });
    const two = estimateDrift(observations({ takeMs: 10_000, ppm: -520 }));
    expect(two.driftPpm).toBeNull();
    expect(two.driftStdErrPpm).toBeNull();
    expect(two.sampleCount).toBe(2);
    expect(two.spanMs).toBe(5000);
  });

  it("ignores non-finite observations", () => {
    const estimator = new DriftEstimator();
    for (const point of observations({ takeMs: 60_000, ppm: -520 })) {
      estimator.add(point.wallMs, point.mediaMs);
    }
    estimator.add(Number.NaN, 5);
    estimator.add(70_000, Number.POSITIVE_INFINITY);

    expect(estimator.estimate().sampleCount).toBe(12);
    expect(estimator.estimate().driftPpm).toBeCloseTo(-520, 3);
  });
});
