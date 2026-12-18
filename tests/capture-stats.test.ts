import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CaptureMeter, sanitizeCaptureStats } from "@/lib/capture-stats";
import { WebmTimelineReader } from "@/lib/webm-timeline";

function fixtureChunks(name: string): Uint8Array[] {
  const dir = path.resolve(__dirname, "fixtures/webm");
  const bytes = new Uint8Array(readFileSync(path.join(dir, `${name}.webm`)));
  const { chunkSizes } = JSON.parse(
    readFileSync(path.join(dir, `${name}.json`), "utf8"),
  ) as { chunkSizes: number[] };
  let offset = 0;
  return chunkSizes.map((size) => {
    const chunk = bytes.slice(offset, offset + size);
    offset += size;
    return chunk;
  });
}

/** Media time captured after each recorder chunk, per the timeline reader. */
function mediaEndAfterEachChunk(chunks: Uint8Array[]): number[] {
  const reader = new WebmTimelineReader();
  return chunks.map((chunk) => {
    reader.push(chunk);
    return reader.snapshot().mediaEndMs!;
  });
}

function clock(startAt = 10_000) {
  let now = startAt;
  return {
    now: () => now,
    set: (value: number) => {
      now = value;
    },
  };
}

describe("CaptureMeter", () => {
  it.each(["chromium", "webkit"])(
    "measures drift from real %s recorder chunks against the monotonic clock",
    async (name) => {
      const chunks = fixtureChunks(name);
      const mediaEnds = mediaEndAfterEachChunk(chunks);
      const time = clock();
      const meter = new CaptureMeter({ now: time.now, userAgent: "TestAgent/1.0" });

      time.set(10_000);
      meter.markStarted();
      // Deliver each chunk at the wall time a recorder whose media clock runs
      // 520 ppm slow would: wall = media / (1 - 520e-6), plus a fixed lag.
      for (const [index, chunk] of chunks.entries()) {
        time.set(10_000 + mediaEnds[index]! / (1 - 520e-6) + 35);
        meter.observeChunk(new Blob([chunk as BlobPart]));
      }
      // Stop at the instant the last of the media was captured, so the total
      // media agrees with the fit.
      const stopAt = mediaEnds.at(-1)! / (1 - 520e-6);
      time.set(10_000 + stopAt);
      meter.markStopRequested();
      const stats = await meter.finish();

      expect(stats.driftSampleCount).toBe(chunks.length);
      expect(stats.driftPpm).toBeCloseTo(-520, 3);
      expect(stats.driftEndpointPpm).toBeCloseTo(-520, 3);
      expect(stats.driftStdErrPpm).toBeLessThan(0.01);
      expect(stats.captureWallDurationMs).toBe(Math.round(stopAt));
      expect(stats.recorderUserAgent).toBe("TestAgent/1.0");
    },
  );

  it("does not report confident drift when only chunk delivery is falling behind", async () => {
    // The media clock is exact, but each chunk is delivered a little later
    // than the last: 520 ms of extra latency by the end of ~1000 s. Arrival
    // times alone look exactly like a -520 ppm clock. The total media
    // captured by stop does not, and must veto the fit.
    const time = clock();
    const meter = new CaptureMeter({ now: time.now });
    meter.markStarted();
    const chunkCount = 200;
    const chunkMs = 5000;
    for (let index = 1; index <= chunkCount; index += 1) {
      const mediaMs = index * chunkMs;
      const latencyMs = (520 * index) / chunkCount;
      time.set(10_000 + mediaMs + latencyMs);
      meter.observeMediaTime(mediaMs);
    }
    // Stop: the final flush brings the media up to the stop instant.
    const stopAt = chunkCount * chunkMs + 520 + 2000;
    time.set(10_000 + stopAt);
    meter.markStopRequested();
    meter.observeMediaTime(stopAt);
    const stats = await meter.finish();

    expect(stats.driftPpm).toBeCloseTo(-520, 0);
    expect(Math.abs(stats.driftEndpointPpm!)).toBeLessThan(5);
    // Far too uncertain to act on: the error bar is of the order of the
    // disagreement, not the near-zero error of the fit itself.
    expect(stats.driftStdErrPpm!).toBeGreaterThan(300);
  });

  it("is not confident when a small, steady delivery delay fakes drift on a short take", async () => {
    // 60 s, drift-free, but each 5 s chunk arrives 5 ms later than the last.
    // The fit sees a clean -1000 ppm line. The total media says 0. The gap is
    // well inside what start/stop latency could explain on a take this short,
    // which is exactly why it must count against the fit in full.
    const time = clock();
    const meter = new CaptureMeter({ now: time.now });
    meter.markStarted();
    for (let index = 1; index <= 12; index += 1) {
      time.set(10_000 + index * 5000 + index * 5);
      meter.observeMediaTime(index * 5000);
    }
    time.set(10_000 + 60_060);
    meter.markStopRequested();
    meter.observeMediaTime(60_060);
    const stats = await meter.finish();

    expect(stats.driftPpm).toBeCloseTo(-1000, -1);
    expect(Math.abs(stats.driftEndpointPpm!)).toBeLessThan(5);
    // A consumer gating on driftPpm against its uncertainty must not correct.
    expect(stats.driftStdErrPpm!).toBeGreaterThan(Math.abs(stats.driftPpm!) * 0.9);
  });

  it("keeps a real drift confident when the total media captured agrees with the fit", async () => {
    const time = clock();
    const meter = new CaptureMeter({ now: time.now });
    meter.markStarted();
    const chunkCount = 924; // 77 minutes
    const rate = 1 - 520e-6;
    for (let index = 1; index <= chunkCount; index += 1) {
      time.set(10_000 + index * 5000 + 40);
      meter.observeMediaTime(index * 5000 * rate);
    }
    const stopAt = chunkCount * 5000 + 3000;
    time.set(10_000 + stopAt);
    meter.markStopRequested();
    meter.observeMediaTime(stopAt * rate - 40);
    const stats = await meter.finish();

    expect(stats.driftPpm).toBeCloseTo(-520, 0);
    expect(Math.abs(stats.driftEndpointPpm! - -520)).toBeLessThan(15);
    // Confident: the uncertainty is a few percent of the drift itself.
    expect(stats.driftStdErrPpm!).toBeLessThan(15);
  });

  it("measures the endpoint check over the first-to-last packet span, not from zero", async () => {
    // A stream whose first packet is stamped 5000 ms rather than 0. That
    // offset is not captured audio and must not count as such.
    const header = [
      0x1a, 0x45, 0xdf, 0xa3, 0x80,
      0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    ];
    const cluster = (timestampMs: number) => [
      0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      0xe7, 0x82, (timestampMs >> 8) & 0xff, timestampMs & 0xff,
      0xa3, 0x85, 0x81, 0x00, 0x00, 0x80, 0xf8,
    ];
    const time = clock();
    const meter = new CaptureMeter({ now: time.now });
    meter.markStarted();
    for (let second = 0; second < 10; second += 1) {
      time.set(10_000 + second * 1000);
      const bytes = [...(second === 0 ? header : []), ...cluster(5000 + second * 1000)];
      meter.observeChunk(new Blob([new Uint8Array(bytes)]));
    }
    time.set(10_000 + 10_000);
    meter.markStopRequested();
    meter.observeChunk(new Blob([new Uint8Array(cluster(15_000))]));
    const stats = await meter.finish();

    // 10 000 ms of media (5000 → 15 000) over 10 000 ms of capture.
    expect(stats.driftEndpointPpm).toBeCloseTo(0, 3);
    expect(stats.driftPpm).toBeCloseTo(0, 3);
    expect(stats.driftStdErrPpm!).toBeLessThan(1);
  });

  it("offers no cross-check, and so no confidence, when the stream ends inside a packet", async () => {
    const chunks = fixtureChunks("chromium");
    const mediaEnds = mediaEndAfterEachChunk(chunks);
    const time = clock();
    const meter = new CaptureMeter({ now: time.now });
    meter.markStarted();
    for (const [index, chunk] of chunks.slice(0, 3).entries()) {
      time.set(10_000 + mediaEnds[index]!);
      meter.observeChunk(new Blob([chunk as BlobPart]));
    }
    time.set(10_000 + mediaEnds[3]!);
    meter.markStopRequested();
    // The final chunk is cut off partway through its last block: the total
    // media captured is not known, only a prefix of it.
    const last = chunks[3]!;
    meter.observeChunk(new Blob([last.slice(0, last.length - 50) as BlobPart]));
    const stats = await meter.finish();

    expect(stats.driftEndpointPpm).toBeNull();
    expect(stats.driftPpm).not.toBeNull();
    // A fit nothing could corroborate must not carry an error bar that
    // invites acting on it.
    expect(stats.driftStdErrPpm).toBeNull();
  });

  it("leaves the chunk flushed after stop out of the fit", async () => {
    const chunks = fixtureChunks("chromium");
    const mediaEnds = mediaEndAfterEachChunk(chunks);
    const time = clock();
    const meter = new CaptureMeter({ now: time.now });
    meter.markStarted();
    for (const [index, chunk] of chunks.slice(0, 3).entries()) {
      time.set(10_000 + mediaEnds[index]!);
      meter.observeChunk(new Blob([chunk as BlobPart]));
    }
    time.set(10_000 + 2500);
    meter.markStopRequested();
    // The final chunk can arrive long after the audio it holds was captured
    // (issue #216): its arrival time says nothing about the media clock.
    time.set(10_000 + 9000);
    meter.observeChunk(new Blob([chunks[3] as BlobPart]));
    const stats = await meter.finish();

    expect(stats.driftSampleCount).toBe(3);
    expect(stats.driftPpm).toBeCloseTo(0, 3);
    expect(stats.captureWallDurationMs).toBe(2500);
  });

  it("keeps its place in the stream when a chunk arrives before start is marked", async () => {
    const chunks = fixtureChunks("chromium");
    const mediaEnds = mediaEndAfterEachChunk(chunks);
    const time = clock();
    const meter = new CaptureMeter({ now: time.now });
    meter.observeChunk(new Blob([chunks[0] as BlobPart]));
    meter.markStarted();
    for (const [index, chunk] of chunks.entries()) {
      if (index === 0) continue;
      time.set(10_000 + mediaEnds[index]!);
      meter.observeChunk(new Blob([chunk as BlobPart]));
    }
    const stats = await meter.finish();

    expect(stats.driftSampleCount).toBe(chunks.length - 1);
    expect(stats.driftPpm).toBeCloseTo(0, 3);
  });

  it("does not count a chunk that completes no new packet as a drift sample", async () => {
    const chunks = fixtureChunks("chromium");
    const mediaEnds = mediaEndAfterEachChunk(chunks);
    const time = clock();
    const meter = new CaptureMeter({ now: time.now });
    meter.markStarted();
    time.set(10_000 + mediaEnds[0]!);
    meter.observeChunk(new Blob([chunks[0] as BlobPart]));
    // The recorder hands over the first few bytes of the next block on their
    // own, much later: no packet completes, so the media clock has not moved
    // and this arrival says nothing about it.
    time.set(10_000 + mediaEnds[0]! + 400);
    meter.observeChunk(new Blob([chunks[1]!.slice(0, 5) as BlobPart]));
    time.set(10_000 + mediaEnds[1]!);
    meter.observeChunk(new Blob([chunks[1]!.slice(5) as BlobPart]));
    time.set(10_000 + mediaEnds[2]!);
    meter.observeChunk(new Blob([chunks[2] as BlobPart]));
    const stats = await meter.finish();

    expect(stats.driftSampleCount).toBe(3);
    expect(stats.driftPpm).toBeCloseTo(0, 3);
  });

  it("still reports the capture duration when chunks are not parseable WebM", async () => {
    const time = clock();
    const meter = new CaptureMeter({ now: time.now });
    meter.markStarted();
    time.set(15_000);
    meter.observeChunk(new Blob(["chunk-0"]));
    time.set(20_000);
    meter.observeChunk(new Blob(["chunk-1"]));
    time.set(21_250.4);
    meter.markStopRequested();
    const stats = await meter.finish();

    expect(stats).toEqual({
      captureWallDurationMs: 11_250,
      driftPpm: null,
      driftStdErrPpm: null,
      driftSampleCount: 0,
      driftSpanMs: 0,
      driftEndpointPpm: null,
      recorderUserAgent: null,
    });
  });

  it("does not wait forever for a chunk that never finishes reading", async () => {
    const time = clock();
    const meter = new CaptureMeter({ now: time.now, finishTimeoutMs: 20 });
    meter.markStarted();
    time.set(15_000);
    // A read that never settles. Measurement is optional; the upload's
    // completion, which waits on finish(), is not.
    const stuck = { arrayBuffer: () => new Promise<ArrayBuffer>(() => {}) } as unknown as Blob;
    meter.observeChunk(stuck);
    time.set(20_000);
    meter.markStopRequested();

    const stats = await meter.finish();

    expect(stats).toMatchObject({
      captureWallDurationMs: 10_000,
      driftPpm: null,
      driftStdErrPpm: null,
      driftEndpointPpm: null,
      driftSampleCount: 0,
    });
  });

  it("reports no capture duration when the recorder never started", async () => {
    const meter = new CaptureMeter({ now: () => 1 });
    expect((await meter.finish()).captureWallDurationMs).toBeNull();
  });
});

describe("sanitizeCaptureStats", () => {
  it("accepts a well-formed report", () => {
    expect(
      sanitizeCaptureStats({
        captureWallDurationMs: 4_620_000.4,
        driftPpm: -520.25,
        driftStdErrPpm: 1.5,
        driftSampleCount: 924,
        driftSpanMs: 4_615_000,
        driftEndpointPpm: -518.75,
        recorderUserAgent: "Mozilla/5.0 (Macintosh) Version/26.0 Safari/605.1.15",
      }),
    ).toEqual({
      captureWallDurationMs: 4_620_000,
      driftPpm: -520.25,
      driftStdErrPpm: 1.5,
      driftSampleCount: 924,
      driftSpanMs: 4_615_000,
      driftEndpointPpm: -518.75,
      recorderUserAgent: "Mozilla/5.0 (Macintosh) Version/26.0 Safari/605.1.15",
    });
  });

  it("returns null for a missing or non-object report", () => {
    expect(sanitizeCaptureStats(undefined)).toBeNull();
    expect(sanitizeCaptureStats(null)).toBeNull();
    expect(sanitizeCaptureStats("520")).toBeNull();
    expect(sanitizeCaptureStats([1, 2])).toBeNull();
  });

  it("nulls out fields that are malformed or implausible, keeping the rest", () => {
    expect(
      sanitizeCaptureStats({
        captureWallDurationMs: -5,
        driftPpm: "fast",
        driftStdErrPpm: Number.NaN,
        driftSampleCount: 12.5,
        driftSpanMs: 60_000,
        recorderUserAgent: 42,
      }),
    ).toEqual({
      captureWallDurationMs: null,
      driftPpm: null,
      driftStdErrPpm: null,
      driftSampleCount: null,
      driftSpanMs: 60_000,
      driftEndpointPpm: null,
      recorderUserAgent: null,
    });
  });

  it("drops a drift figure too large to be clock drift, with its error", () => {
    const stats = sanitizeCaptureStats({ driftPpm: 250_000, driftStdErrPpm: 3 });
    expect(stats?.driftPpm).toBeNull();
    expect(stats?.driftStdErrPpm).toBeNull();
  });

  it("strips control characters, which the database rejects, from the user agent", () => {
    const stats = sanitizeCaptureStats({
      recorderUserAgent: "Mozilla/5.0\u0000 (Mac\u0007intosh)\n Safari",
    });
    expect(stats?.recorderUserAgent).toBe("Mozilla/5.0 (Macintosh) Safari");
  });

  it("drops an endpoint drift figure too large to be clock drift", () => {
    expect(sanitizeCaptureStats({ driftEndpointPpm: 9e9 })?.driftEndpointPpm).toBeNull();
    expect(sanitizeCaptureStats({ driftEndpointPpm: -12.5 })?.driftEndpointPpm).toBe(-12.5);
  });

  it("truncates an overlong user agent", () => {
    const stats = sanitizeCaptureStats({ recorderUserAgent: "x".repeat(2000) });
    expect(stats?.recorderUserAgent).toHaveLength(512);
  });
});
