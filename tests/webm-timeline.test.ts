import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  WebmTimelineReader,
  measureWebmTimeline,
  measureWebmTimelineFromEnds,
  opusPacketDurationMs,
} from "@/lib/webm-timeline";

type Fixture = {
  bytes: Uint8Array;
  chunkSizes: number[];
  packetCount: number;
  firstPacketPtsMs: number;
  lastPacketPtsMs: number;
  lastPacketDurationMs: number;
};

function fixture(name: string): Fixture {
  const dir = path.resolve(__dirname, "fixtures/webm");
  return {
    bytes: new Uint8Array(readFileSync(path.join(dir, `${name}.webm`))),
    ...JSON.parse(readFileSync(path.join(dir, `${name}.json`), "utf8")),
  };
}

// tailLengths: tail sizes that reach back past a Cluster start. Chromium
// starts a cluster per recorder chunk (the last at byte 6889 of 7835); WebKit
// wrote this short take as one cluster starting at byte 146 of 16287.
const cases = [
  { name: "chromium", writingApp: "Chrome", tailLengths: [1500, 3000, 7000] },
  { name: "webkit", writingApp: "WebKit", tailLengths: [16141, 16200] },
] as const;

describe("opusPacketDurationMs", () => {
  it("reads frame size and frame count from the TOC byte", () => {
    // CELT fullband 2.5 ms, one frame (what WebKit writes).
    expect(opusPacketDurationMs(new Uint8Array([0xe0]))).toBe(2.5);
    // CELT fullband 20 ms, one frame.
    expect(opusPacketDurationMs(new Uint8Array([0xf8]))).toBe(20);
    // SILK narrowband 60 ms, one frame.
    expect(opusPacketDurationMs(new Uint8Array([0x18]))).toBe(60);
    // Two 20 ms frames (code 1).
    expect(opusPacketDurationMs(new Uint8Array([0xf9]))).toBe(40);
    // Code 3: frame count in the next byte — three 20 ms frames.
    expect(opusPacketDurationMs(new Uint8Array([0xfb, 0x03]))).toBe(60);
    expect(opusPacketDurationMs(new Uint8Array([]))).toBe(0);
  });
});

describe.each(cases)("WebM timeline of a real $name recording", ({ name, writingApp, tailLengths }) => {
  const f = fixture(name);
  const expectedEndMs = f.lastPacketPtsMs + f.lastPacketDurationMs;

  it("measures last packet pts + duration from the whole file", () => {
    const timeline = measureWebmTimeline(f.bytes);

    expect(timeline.packetCount).toBe(f.packetCount);
    expect(timeline.firstPacketPtsMs).toBe(f.firstPacketPtsMs);
    expect(timeline.lastPacketPtsMs).toBe(f.lastPacketPtsMs);
    expect(timeline.lastPacketDurationMs).toBe(f.lastPacketDurationMs);
    expect(timeline.mediaEndMs).toBe(expectedEndMs);
    expect(timeline.codecId).toBe("A_OPUS");
    expect(timeline.writingApp).toBe(writingApp);
  });

  it("advances the media end monotonically across the recorder's own chunks", () => {
    const reader = new WebmTimelineReader();
    const ends: number[] = [];
    let offset = 0;
    for (const size of f.chunkSizes) {
      reader.push(f.bytes.subarray(offset, offset + size));
      offset += size;
      ends.push(reader.snapshot().mediaEndMs ?? -1);
    }

    expect(ends[0]).toBeGreaterThan(0);
    expect([...ends].sort((a, b) => a - b)).toEqual(ends);
    expect(ends.at(-1)).toBe(expectedEndMs);
    expect(reader.snapshot().packetCount).toBe(f.packetCount);
  });

  it("is independent of where the byte stream is split", () => {
    const reader = new WebmTimelineReader();
    for (let offset = 0; offset < f.bytes.length; offset += 7) {
      reader.push(f.bytes.subarray(offset, offset + 7));
    }

    expect(reader.snapshot().mediaEndMs).toBe(expectedEndMs);
    expect(reader.snapshot().packetCount).toBe(f.packetCount);
  });

  it("measures the same end from only the head and tail of the file", () => {
    const head = f.bytes.subarray(0, 600);
    for (const tailLength of tailLengths) {
      const tail = f.bytes.subarray(f.bytes.length - tailLength);
      const timeline = measureWebmTimelineFromEnds(head, tail);

      expect(timeline?.mediaEndMs, `tail of ${tailLength} bytes`).toBe(expectedEndMs);
      expect(timeline?.firstPacketPtsMs).toBe(0);
      expect(timeline?.writingApp).toBe(writingApp);
    }
  });
});

describe("WebM timeline edge cases", () => {
  it("returns null from head and tail when the tail holds no cluster start", () => {
    const f = fixture("chromium");
    // 40 bytes cannot contain a cluster header plus a whole block.
    expect(
      measureWebmTimelineFromEnds(
        f.bytes.subarray(0, 600),
        f.bytes.subarray(f.bytes.length - 40),
      ),
    ).toBeNull();
  });

  it("reports no timeline for bytes that are not WebM", () => {
    const reader = new WebmTimelineReader();
    reader.push(new TextEncoder().encode("this is not a webm recording at all"));

    expect(reader.snapshot().mediaEndMs).toBeNull();
    expect(reader.snapshot().packetCount).toBe(0);
    expect(measureWebmTimeline(new Uint8Array([0])).mediaEndMs).toBeNull();
  });

  it("keeps what it measured when the file is cut mid-block", () => {
    const f = fixture("chromium");
    const cut = measureWebmTimeline(f.bytes.subarray(0, f.bytes.length - 50));

    expect(cut.packetCount).toBe(f.packetCount - 1);
    expect(cut.mediaEndMs).toBeLessThan(f.lastPacketPtsMs + f.lastPacketDurationMs);
    expect(cut.mediaEndMs).toBeGreaterThan(2000);
  });
});
