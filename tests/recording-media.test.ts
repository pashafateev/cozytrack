import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  encoderFamily,
  measureStoredWebm,
  type ObjectRangeReader,
} from "@/lib/recording-media";

function fixtureBytes(name: string): Uint8Array {
  return new Uint8Array(
    readFileSync(path.resolve(__dirname, "fixtures/webm", `${name}.webm`)),
  );
}

/** An object store holding one file, answering byte-range reads like S3. */
function rangeReaderOver(file: Uint8Array) {
  const reads: Array<[number, number]> = [];
  const readRange: ObjectRangeReader = vi.fn(async (_key, start, end) => {
    reads.push([start, end]);
    return { bytes: file.slice(start, end + 1), totalSize: file.length };
  });
  return { readRange, reads };
}

describe("measureStoredWebm", () => {
  it("measures a small recording from a single read", async () => {
    const file = fixtureBytes("webkit");
    const { readRange, reads } = rangeReaderOver(file);

    const timeline = await measureStoredWebm("key", { readRange });

    expect(timeline?.mediaEndMs).toBe(2503.5);
    expect(timeline?.firstPacketPtsMs).toBe(0);
    expect(timeline?.writingApp).toBe("WebKit");
    expect(reads).toHaveLength(1);
  });

  it("measures a large recording from its head and tail only", async () => {
    const file = fixtureBytes("chromium");
    const { readRange, reads } = rangeReaderOver(file);

    // Shrunk windows make the 7.8 kB fixture "large": its last two clusters
    // start at bytes 4641 and 6889, both inside a 3300-byte tail.
    const timeline = await measureStoredWebm("key", {
      readRange,
      headBytes: 600,
      tailBytes: 3300,
    });

    expect(timeline?.mediaEndMs).toBe(2459);
    expect(timeline?.writingApp).toBe("Chrome");
    expect(reads).toEqual([
      [0, 599],
      [file.length - 3300, file.length - 1],
    ]);
  });

  it("scans a large file with an unparseable tail in bounded reads, never whole", async () => {
    // WebKit wrote this fixture as a single cluster starting at byte 146, so
    // a 1500-byte tail holds no cluster start to parse from.
    const file = fixtureBytes("webkit");
    const { readRange, reads } = rangeReaderOver(file);

    const timeline = await measureStoredWebm("key", {
      readRange,
      headBytes: 600,
      tailBytes: 1500,
      scanChunkBytes: 2000,
    });

    expect(timeline?.mediaEndMs).toBe(2503.5);
    expect(timeline?.packetCount).toBe(1004);
    for (const [start, end] of reads) {
      expect(end - start + 1).toBeLessThanOrEqual(2000);
    }
  });

  it("gives up without scanning when an unparseable-tail file exceeds the scan limit", async () => {
    const file = fixtureBytes("webkit");
    const { readRange, reads } = rangeReaderOver(file);

    const timeline = await measureStoredWebm("key", {
      readRange,
      headBytes: 600,
      tailBytes: 1500,
      scanChunkBytes: 2000,
      maxScanBytes: 8000,
    });

    expect(timeline).toBeNull();
    // Only the head and the tail were ever requested.
    expect(reads).toEqual([
      [0, 599],
      [file.length - 1500, file.length - 1],
    ]);
  });

  it("pins every later read to the object version the first read saw", async () => {
    const file = fixtureBytes("chromium");
    const seen: Array<string | undefined> = [];
    const readRange: ObjectRangeReader = async (_key, start, end, ifMatch) => {
      seen.push(ifMatch);
      return { bytes: file.slice(start, end + 1), totalSize: file.length, etag: '"v1"' };
    };

    await measureStoredWebm("key", { readRange, headBytes: 600, tailBytes: 3300 });

    expect(seen).toEqual([undefined, '"v1"']);
  });

  it.each([
    ["a small file", {}],
    ["a large file", { headBytes: 600, tailBytes: 1500, scanChunkBytes: 2000 }],
  ])("reports nothing for %s truncated mid-packet", async (_name, windows) => {
    // Valid packets, then a file that stops partway through one. The readable
    // prefix must not be passed off as the duration of the stored segment.
    const whole = fixtureBytes("chromium");
    const { readRange } = rangeReaderOver(whole.subarray(0, whole.length - 50));

    expect(await measureStoredWebm("key", { readRange, ...windows })).toBeNull();
  });

  it("reports nothing for a file cut between whole blocks of a sized cluster", async () => {
    // EBML header, unknown-size Segment, then a Cluster declaring 24 bytes
    // (timestamp + three blocks) of which only the first two blocks exist.
    const block = (ms: number) => [0xa3, 0x85, 0x81, 0x00, ms, 0x80, 0xf8];
    const file = new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x80,
      0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      0x1f, 0x43, 0xb6, 0x75, 0x80 | 24,
      0xe7, 0x81, 0x00,
      ...block(0), ...block(20),
    ]);
    const { readRange } = rangeReaderOver(file);

    expect(await measureStoredWebm("key", { readRange })).toBeNull();
  });

  it("reports nothing when a sized segment has lost whole trailing clusters", async () => {
    // A Segment declaring four 15-byte clusters, of which the file holds only
    // three. The file is "large" for these windows, and its tail holds a
    // whole cluster ending exactly at the last byte — which looks clean on
    // its own. Only the Segment's declared end gives the truncation away.
    const cluster = (timestampMs: number) => [
      0x1f, 0x43, 0xb6, 0x75, 0x80 | 10,
      0xe7, 0x81, timestampMs,
      0xa3, 0x85, 0x81, 0x00, 0x00, 0x80, 0xf8,
    ];
    const clusters = [cluster(0), cluster(20), cluster(40), cluster(60)].flat();
    const whole = new Uint8Array([
      0x1a, 0x45, 0xdf, 0xa3, 0x80,
      0x18, 0x53, 0x80, 0x67, 0x80 | clusters.length,
      ...clusters,
    ]);
    const windows = { headBytes: 25, tailBytes: 15, scanChunkBytes: 16 };

    const intact = await measureStoredWebm("key", {
      readRange: rangeReaderOver(whole).readRange,
      ...windows,
    });
    expect(intact?.mediaEndMs).toBe(60);

    const truncated = await measureStoredWebm("key", {
      readRange: rangeReaderOver(whole.subarray(0, whole.length - 15)).readRange,
      ...windows,
    });
    expect(truncated).toBeNull();
  });

  it("stops reading once its time budget is cancelled", async () => {
    const file = fixtureBytes("webkit");
    const { readRange, reads } = rangeReaderOver(file);
    const controller = new AbortController();
    const cancelling: ObjectRangeReader = async (key, start, end, ifMatch) => {
      const result = await readRange(key, start, end, ifMatch);
      // The budget runs out while the scan is under way.
      if (reads.length === 4) controller.abort();
      return result;
    };

    await expect(
      measureStoredWebm("key", {
        readRange: cancelling,
        headBytes: 600,
        tailBytes: 1500,
        scanChunkBytes: 2000,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    expect(reads).toHaveLength(4);
  });

  it("reports nothing for a file whose tail is corrupt", async () => {
    const file = fixtureBytes("webkit").slice();
    file.fill(0, file.length - 200);
    const { readRange } = rangeReaderOver(file);

    expect(
      await measureStoredWebm("key", {
        readRange,
        headBytes: 600,
        tailBytes: 1500,
        scanChunkBytes: 2000,
      }),
    ).toBeNull();
  });

  it("returns null for a file with no audio packets", async () => {
    const { readRange } = rangeReaderOver(new Uint8Array([5, 6, 7]));

    expect(await measureStoredWebm("key", { readRange })).toBeNull();
  });
});

describe("encoderFamily", () => {
  it("prefers the app the file itself names", () => {
    expect(encoderFamily({ writingApp: "WebKit", muxingApp: "WebKit" }, null)).toBe("webkit");
    expect(encoderFamily({ writingApp: "Chrome", muxingApp: "Chrome" }, null)).toBe("chrome");
    expect(
      encoderFamily(
        { writingApp: "WebKit", muxingApp: null },
        "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36",
      ),
    ).toBe("webkit");
    expect(encoderFamily({ writingApp: "Lavf61.7.100", muxingApp: null }, null)).toBe("ffmpeg");
  });

  it("falls back to the recorder user agent", () => {
    const none = { writingApp: null, muxingApp: null };
    expect(
      encoderFamily(none, "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Version/26.0 Safari/605.1.15"),
    ).toBe("webkit");
    expect(
      encoderFamily(none, "Mozilla/5.0 (X11; Linux) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36"),
    ).toBe("chrome");
    expect(encoderFamily(none, "Mozilla/5.0 (X11; Linux; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe("firefox");
    // Every iOS browser records through WebKit, whatever it calls itself.
    expect(
      encoderFamily(none, "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0) AppleWebKit/605.1.15 CriOS/140.0 Mobile Safari/604.1"),
    ).toBe("webkit");
    expect(encoderFamily(none, null)).toBeNull();
    expect(encoderFamily(none, "curl/8.0")).toBeNull();
  });
});
