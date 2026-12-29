import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// measureRecordingFile describes the one stored file it is given.

const mocks = vi.hoisted(() => ({
  objects: new Map<string, Uint8Array>(),
  getObjectRange: vi.fn(),
}));

vi.mock("@/lib/s3", () => ({ getObjectRange: mocks.getObjectRange }));

import { measureRecordingFile } from "@/lib/recording-media";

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

describe("measureRecordingFile", () => {
  it("measures the file at the key it is given", async () => {
    mocks.objects.set("upload", fixtureBytes("chromium"));

    expect(await measureRecordingFile("upload", null)).toEqual({
      encodedMediaDurationMs: 2459,
      encoderFamily: "chrome",
    });
  });

  it("gives up when the file changes between reads", async () => {
    mocks.getObjectRange.mockRejectedValue(
      Object.assign(new Error("PreconditionFailed"), { $metadata: { httpStatusCode: 412 } }),
    );

    // The caller completes the segment without the figures.
    await expect(measureRecordingFile("upload", null)).rejects.toThrow("PreconditionFailed");
  });

  it("reports no duration when the file's timestamps are implausibly large", async () => {
    // A hand-built WebM: one packet at 0 and one at 2^40 ms (about 35 years).
    // Such a value would overflow the 32-bit duration column and fail the
    // segment update, taking the completion down with it.
    const block = [0xa3, 0x85, 0x81, 0x00, 0x00, 0x80, 0xf8];
    const cluster = (timestamp: number[]) => [
      0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      0xe7, 0x80 | timestamp.length, ...timestamp,
      ...block,
    ];
    mocks.objects.set(
      "upload",
      new Uint8Array([
        0x1a, 0x45, 0xdf, 0xa3, 0x80,
        0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
        ...cluster([0x00]),
        ...cluster([0x01, 0x00, 0x00, 0x00, 0x00, 0x00]),
      ]),
    );

    const measured = await measureRecordingFile("upload", null);

    expect(measured.encodedMediaDurationMs).toBeNull();
  });
});
