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

// tailLengths: tail sizes that hold at least two Cluster starts, which the
// head-and-tail measurement needs to cross-check itself. Chromium starts a
// cluster per recorder chunk (at bytes 146, 2393, 4641 and 6889 of 7835).
// WebKit wrote this short take as one cluster, so no tail qualifies.
const cases = [
  { name: "chromium", writingApp: "Chrome", tailLengths: [3300, 5500, 7000] },
  { name: "webkit", writingApp: "WebKit", tailLengths: [] },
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

describe("head-and-tail cross-check", () => {
  it("declines when the tail holds only one cluster start to go on", () => {
    const chromium = fixture("chromium");
    expect(
      measureWebmTimelineFromEnds(
        chromium.bytes.subarray(0, 600),
        chromium.bytes.subarray(chromium.bytes.length - 1500),
      ),
    ).toBeNull();
    const webkit = fixture("webkit");
    expect(
      measureWebmTimelineFromEnds(
        webkit.bytes.subarray(0, 600),
        webkit.bytes.subarray(webkit.bytes.length - 16200),
      ),
    ).toBeNull();
  });

  it("does not trust a parseable cluster signature that sits inside a packet", () => {
    const EBML = [0x1a, 0x45, 0xdf, 0xa3, 0x80];
    const SEGMENT = [0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
    const CLUSTER = [0x1f, 0x43, 0xb6, 0x75, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
    const simpleBlock = (ms: number) => [0xa3, 0x85, 0x81, 0x00, ms, 0x80, 0xf8];
    // Audio bytes that happen to read as: a cluster start, a timestamp of
    // 127 ms and one whole block — ending exactly where the packet ends.
    const lookalike = [...CLUSTER, 0xe7, 0x81, 0x7f, ...simpleBlock(5)];
    const packet = [0xa3, 0x80 | (5 + lookalike.length), 0x81, 0x00, 10, 0x80, 0xf8, ...lookalike];
    const file = new Uint8Array([
      ...EBML, ...SEGMENT, ...CLUSTER, 0xe7, 0x81, 0x00,
      ...simpleBlock(0),
      ...packet,
      ...simpleBlock(20),
    ]);
    // The truth, reading the file in order: the last packet starts at 20 ms.
    expect(measureWebmTimeline(file).lastPacketPtsMs).toBe(20);

    // A tail that begins at the lookalike parses cleanly to the end of the
    // file and would put the last packet at 127 + 20 ms.
    const tailStart = file.length - (lookalike.length + simpleBlock(20).length);
    expect(
      measureWebmTimelineFromEnds(file.subarray(0, 40), file.subarray(tailStart)),
    ).toBeNull();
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

// Hand-built WebM pieces for cases no recorder produces on demand.
const EBML_HEADER = [0x1a, 0x45, 0xdf, 0xa3, 0x80];
const SEGMENT_UNKNOWN = [0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const CLUSTER_ID = [0x1f, 0x43, 0xb6, 0x75];
const CLUSTER_UNKNOWN = [...CLUSTER_ID, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const TIMESTAMP_ZERO = [0xe7, 0x81, 0x00];
/** A SimpleBlock on track 1 holding a one-byte packet, at a relative time. */
function block(relativeMs: number): number[] {
  return [0xa3, 0x85, 0x81, (relativeMs >> 8) & 0xff, relativeMs & 0xff, 0x80, 0xf8];
}

describe("sized containers", () => {
  it("reads an ffmpeg-remuxed file with sized elements to a clean end", () => {
    const bytes = new Uint8Array(
      readFileSync(path.resolve(__dirname, "fixtures/webm/chromium-remuxed.webm")),
    );
    const reader = new WebmTimelineReader();
    reader.push(bytes);

    expect(reader.atElementBoundary).toBe(true);
    expect(reader.snapshot().packetCount).toBe(41);
    expect(reader.snapshot().lastPacketPtsMs).toBe(2399);
  });

  it("is not at a clean end when a sized cluster is cut between whole blocks", () => {
    const blocks = [block(0), block(20), block(40)];
    const payload = [...TIMESTAMP_ZERO, ...blocks.flat()];
    const whole = [
      ...EBML_HEADER,
      ...SEGMENT_UNKNOWN,
      ...CLUSTER_ID,
      0x80 | payload.length,
      ...payload,
    ];

    const complete = new WebmTimelineReader();
    complete.push(new Uint8Array(whole));
    expect(complete.atElementBoundary).toBe(true);
    expect(complete.snapshot().packetCount).toBe(3);

    // Drop the last block: every remaining element is whole, but the cluster
    // declared more than the file holds.
    const cut = new WebmTimelineReader();
    cut.push(new Uint8Array(whole.slice(0, whole.length - blocks[2]!.length)));
    expect(cut.snapshot().packetCount).toBe(2);
    expect(cut.atElementBoundary).toBe(false);
  });
});

describe("malformed container boundaries", () => {
  it("rejects a block that runs past the end its cluster declared", () => {
    // The cluster declares 15 bytes: its timestamp, one whole block, and only
    // the first 5 bytes of a second block that actually runs 7. The file ends
    // on a byte boundary all the same.
    const payload = [...TIMESTAMP_ZERO, ...block(0), ...block(20)];
    const reader = new WebmTimelineReader();
    reader.push(
      new Uint8Array([
        ...EBML_HEADER,
        ...SEGMENT_UNKNOWN,
        ...CLUSTER_ID,
        0x80 | (payload.length - 2),
        ...payload,
      ]),
    );

    expect(reader.invalid).toBe(true);
    expect(reader.atElementBoundary).toBe(false);
  });

  it("rejects a block too short to hold its own header", () => {
    // One good packet, then a SimpleBlock declaring a 2-byte payload: not
    // enough for a track number, a timestamp and flags. The stream still ends
    // on an element boundary, but it is not a sound recording.
    const reader = new WebmTimelineReader();
    reader.push(
      new Uint8Array([
        ...EBML_HEADER,
        ...SEGMENT_UNKNOWN,
        ...CLUSTER_UNKNOWN,
        ...TIMESTAMP_ZERO,
        ...block(0),
        0xa3, 0x82, 0x81, 0x00,
      ]),
    );

    expect(reader.invalid).toBe(true);
    expect(reader.atElementBoundary).toBe(false);
  });

  it("accepts a sized cluster followed by a sibling in an unknown-size segment", () => {
    const first = [...TIMESTAMP_ZERO, ...block(0)];
    const reader = new WebmTimelineReader();
    reader.push(
      new Uint8Array([
        ...EBML_HEADER,
        ...SEGMENT_UNKNOWN,
        ...CLUSTER_ID,
        0x80 | first.length,
        ...first,
        ...CLUSTER_UNKNOWN,
        ...TIMESTAMP_ZERO,
        ...block(20),
      ]),
    );

    expect(reader.atElementBoundary).toBe(true);
    expect(reader.snapshot().packetCount).toBe(2);
  });
});

describe("container nesting", () => {
  it("gives up on containers nested deeper than any real file, across many reads", () => {
    // Real files nest the containers this reader enters three deep at most.
    // A crafted file can open sized containers without end; each one would
    // otherwise be remembered until the stream is over.
    // Each container sits wholly inside the one before: 9 bytes of header,
    // and a declared size 9 bytes smaller than its parent's.
    const nested = (depth: number) => {
      const size = 0x10000000 - depth * 9;
      return [
        0xa0, 0x01, 0x00, 0x00, 0x00,
        (size >>> 24) & 0xff, (size >>> 16) & 0xff, (size >>> 8) & 0xff, size & 0xff,
      ];
    };
    const reader = new WebmTimelineReader();
    reader.push(new Uint8Array([...EBML_HEADER, ...SEGMENT_UNKNOWN]));
    let pushes = 0;
    while (!reader.invalid && pushes < 1000) {
      reader.push(new Uint8Array(nested(pushes)));
      pushes += 1;
    }

    expect(reader.invalid).toBe(true);
    expect(pushes).toBeLessThanOrEqual(16);
  });
});

describe("tail search cost", () => {
  it("does not copy the rest of the tail for candidates that end in an incomplete element", () => {
    const head = new Uint8Array([
      ...EBML_HEADER,
      ...SEGMENT_UNKNOWN,
      ...CLUSTER_UNKNOWN,
      ...TIMESTAMP_ZERO,
      ...block(0),
    ]);
    // Each candidate is a cluster start followed by a block claiming 3 MB of
    // payload that never arrives. The parser consumes a dozen bytes and then
    // waits; buffering what is left, per candidate, would copy the tail over
    // and over.
    const unit = [...CLUSTER_UNKNOWN, ...TIMESTAMP_ZERO, 0xa3, 0x10, 0x2d, 0xc6, 0xc0];
    const tail = new Uint8Array(unit.length * 2000);
    for (let i = 0; i < 2000; i += 1) tail.set(unit, i * unit.length);

    const cost = { parsedBytes: 0, copiedBytes: 0 };
    expect(measureWebmTimelineFromEnds(head, tail, { cost })).toBeNull();
    expect(cost.copiedBytes).toBe(0);
    expect(cost.parsedBytes).toBeLessThanOrEqual(tail.length * 5);
  });

  it("stops after a bounded amount of parsing when many cluster candidates fail late", () => {
    const head = new Uint8Array([
      ...EBML_HEADER,
      ...SEGMENT_UNKNOWN,
      ...CLUSTER_UNKNOWN,
      ...TIMESTAMP_ZERO,
      ...block(0),
    ]);
    // 2000 real cluster starts, then one invalid byte at the very end: every
    // candidate parses the whole rest of the tail before failing. Unbounded,
    // that is about 44 MB of parsing for a 44 kB tail.
    const unit = [...CLUSTER_UNKNOWN, ...TIMESTAMP_ZERO, ...block(0)];
    const tail = new Uint8Array(unit.length * 2000 + 1);
    for (let i = 0; i < 2000; i += 1) tail.set(unit, i * unit.length);

    const cost = { parsedBytes: 0, copiedBytes: 0 };
    expect(measureWebmTimelineFromEnds(head, tail, { cost })).toBeNull();
    expect(cost.parsedBytes).toBeGreaterThan(0);
    expect(cost.parsedBytes).toBeLessThanOrEqual(tail.length * 5);
  });
});

