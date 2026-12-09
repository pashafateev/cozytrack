import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// measureSegmentRecording must describe one browser segment, even while a
// concurrent completion is materializing the logical track over the same key.

const mocks = vi.hoisted(() => ({
  objects: new Map<string, Uint8Array>(),
  sourceExists: vi.fn<() => Promise<boolean>>(),
  getObjectRange: vi.fn(),
}));

vi.mock("@/lib/s3", () => ({
  trackSegmentRecordingKey: (s: string, t: string, g: string) => `logical/${s}/${t}/${g}`,
  trackSegmentSourceRecordingKey: (s: string, t: string, g: string) => `source/${s}/${t}/${g}`,
  trackSegmentSourceRecordingExists: mocks.sourceExists,
  getObjectRange: mocks.getObjectRange,
}));

import { measureSegmentRecording } from "@/lib/recording-media";

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(
    readFileSync(path.resolve(__dirname, "fixtures/webm", `${name}.webm`)),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.objects.clear();
  mocks.getObjectRange.mockImplementation(async (key: string, start: number, end: number) => {
    const file = mocks.objects.get(key);
    if (!file) throw Object.assign(new Error("NoSuchKey"), { $metadata: { httpStatusCode: 404 } });
    return { bytes: file.slice(start, end + 1), totalSize: file.length, etag: `"${key}"` };
  });
});

describe("measureSegmentRecording", () => {
  it("measures the segment's own file at the logical key when no source copy exists", async () => {
    mocks.objects.set("logical/s/t/t", fixtureBytes("chromium"));
    mocks.sourceExists.mockResolvedValue(false);

    expect(await measureSegmentRecording("s", "t", "t", null)).toEqual({
      encodedMediaDurationMs: 2459,
      encoderFamily: "chrome",
    });
  });

  it("re-measures from the preserved source when materialization lands mid-measurement", async () => {
    // Before: only the logical key, holding the raw browser segment. While the
    // measurement runs, a concurrent completion preserves that raw file at the
    // source key and overwrites the logical key with the merged track (here
    // the WebKit fixture stands in for the merged file).
    mocks.objects.set("logical/s/t/t", fixtureBytes("webkit"));
    mocks.objects.set("source/s/t/t", fixtureBytes("chromium"));
    mocks.sourceExists.mockResolvedValueOnce(false).mockResolvedValue(true);

    expect(await measureSegmentRecording("s", "t", "t", null)).toEqual({
      encodedMediaDurationMs: 2459,
      encoderFamily: "chrome",
    });
  });

  it("reports nothing when the file changes between reads", async () => {
    mocks.sourceExists.mockResolvedValue(false);
    mocks.getObjectRange.mockRejectedValue(
      Object.assign(new Error("PreconditionFailed"), { $metadata: { httpStatusCode: 412 } }),
    );

    expect(await measureSegmentRecording("s", "t", "t", null)).toEqual({
      encodedMediaDurationMs: null,
      encoderFamily: null,
    });
  });

  it("reports nothing for a segment with no stored file", async () => {
    mocks.sourceExists.mockResolvedValue(false);

    expect(await measureSegmentRecording("s", "t", "t", null)).toEqual({
      encodedMediaDurationMs: null,
      encoderFamily: null,
    });
  });
});
