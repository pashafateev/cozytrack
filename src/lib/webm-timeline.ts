// Reads the packet timeline of a WebM (Matroska) audio recording without
// decoding it: where the first packet starts and where the last one ends
// (last packet pts + its duration). Isomorphic — the browser feeds it the
// recorder's chunks as they arrive, the server feeds it stored files.
//
// It is a flat EBML scanner: it steps into the handful of container elements
// that hold what we need and skips everything else by size, so it copes with
// the unknown-size Segment/Cluster elements live recorders write and with
// input split at arbitrary byte positions.

export type WebmTimeline = {
  /** End of the last packet on the media timeline (pts + duration), in ms. */
  mediaEndMs: number | null;
  firstPacketPtsMs: number | null;
  lastPacketPtsMs: number | null;
  lastPacketDurationMs: number | null;
  /** Null when only part of the file was read. */
  packetCount: number | null;
  codecId: string | null;
  muxingApp: string | null;
  writingApp: string | null;
};

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_CLUSTER = 0x1f43b675;
const ID_BLOCK_GROUP = 0xa0;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_MUXING_APP = 0x4d80;
const ID_WRITING_APP = 0x5741;
const ID_CODEC_ID = 0x86;
const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK = 0xa1;

const CONTAINERS = new Set([
  ID_SEGMENT,
  ID_INFO,
  ID_TRACKS,
  ID_TRACK_ENTRY,
  ID_CLUSTER,
  ID_BLOCK_GROUP,
]);
const LEAVES = new Set([
  ID_TIMESTAMP_SCALE,
  ID_MUXING_APP,
  ID_WRITING_APP,
  ID_CODEC_ID,
  ID_CLUSTER_TIMESTAMP,
  ID_SIMPLE_BLOCK,
  ID_BLOCK,
]);
const CLUSTER_ID_BYTES = [0x1f, 0x43, 0xb6, 0x75];

// A leaf we must read whole is never legitimately this large; anything bigger
// is skipped rather than buffered.
const MAX_LEAF_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMESTAMP_SCALE_NS = 1_000_000;
// The containers this reader enters nest three deep in a real file
// (Segment > Cluster > BlockGroup). Anything much deeper is not WebM, and
// would otherwise let a crafted file grow the open-container list forever.
const MAX_OPEN_CONTAINERS = 8;
// A genuine cluster start parses the rest of the tail once; this leaves room
// for a few false candidates before it.
const TAIL_PARSE_BUDGET_FACTOR = 4;
const CANDIDATE_OVERHEAD_BYTES = 64;

const OPUS_FRAME_MS = [
  // SILK-only: NB, MB, WB
  10, 20, 40, 60, 10, 20, 40, 60, 10, 20, 40, 60,
  // Hybrid: SWB, FB
  10, 20, 10, 20,
  // CELT-only: NB, WB, SWB, FB
  2.5, 5, 10, 20, 2.5, 5, 10, 20, 2.5, 5, 10, 20, 2.5, 5, 10, 20,
];

/** Duration of one Opus packet, read from its TOC byte (RFC 6716 §3.1). */
export function opusPacketDurationMs(packet: Uint8Array): number {
  if (packet.length === 0) return 0;
  const toc = packet[0]!;
  const frameMs = OPUS_FRAME_MS[toc >> 3]!;
  const code = toc & 0x03;
  if (code === 0) return frameMs;
  if (code === 1 || code === 2) return frameMs * 2;
  if (packet.length < 2) return 0;
  return frameMs * (packet[1]! & 0x3f);
}

type ReaderOptions = {
  /**
   * Start inside the Segment, at a Cluster boundary, instead of at the EBML
   * header. Used to read only the tail of a large file.
   */
  resumeAtCluster?: boolean;
  timestampScaleNs?: number;
  codecId?: string | null;
  /**
   * The reader will be given exactly one buffer. An incomplete element at its
   * end is then not copied aside for a later push that will never come.
   */
  oneShot?: boolean;
};

function vintLength(firstByte: number): number {
  // 1xxxxxxx → 1 byte, 01xxxxxx → 2 bytes, … ; 0 → invalid.
  return firstByte === 0 ? 0 : Math.clz32(firstByte) - 23;
}

function decodeText(bytes: Uint8Array): string {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

function readUint(bytes: Uint8Array): number {
  let value = 0;
  for (const byte of bytes) value = value * 256 + byte;
  return value;
}

export class WebmTimelineReader {
  private pending: Uint8Array = new Uint8Array(0);
  private skipRemaining = 0;
  private failed = false;
  // Stream offset of the first byte not yet consumed.
  private offset = 0;
  // Furthest end any sized container has declared. The stream is whole only
  // once it has been read at least this far.
  private declaredEnd = 0;
  // Ends of the sized containers currently open, innermost last. No element
  // may run past the end of the container it sits in.
  private openEnds: number[] = [];
  private copied = 0;
  private started: boolean;
  private timestampScaleNs: number;
  private clusterTimestamp: number | null = null;
  private codecId: string | null;
  private muxingApp: string | null = null;
  private writingApp: string | null = null;
  private packetCount = 0;
  private firstPacketPtsMs: number | null = null;
  private lastPacketPtsMs: number | null = null;
  private lastPacketDurationMs: number | null = null;
  private mediaEndMs: number | null = null;

  constructor(private readonly options: ReaderOptions = {}) {
    this.started = false;
    this.timestampScaleNs = options.timestampScaleNs ?? DEFAULT_TIMESTAMP_SCALE_NS;
    this.codecId = options.codecId ?? null;
  }

  /**
   * True when the input so far is a whole stream: every byte was consumed as
   * whole elements, and no sized container declared content beyond it.
   * Unknown-size containers, which live recorders write, declare no end.
   */
  get atElementBoundary(): boolean {
    return (
      !this.failed &&
      this.pending.length === 0 &&
      this.skipRemaining === 0 &&
      this.offset >= this.declaredEnd
    );
  }

  /**
   * Stream offset of the furthest end any sized container has declared so
   * far, or 0 when none has. A file shorter than this is truncated.
   */
  get declaredEndOffset(): number {
    return this.declaredEnd;
  }

  /**
   * Like atElementBoundary, and also true before any input: a stream nobody
   * has fed is not a truncated one.
   */
  get atStreamBoundary(): boolean {
    return this.offset === 0 && this.pending.length === 0
      ? !this.failed
      : this.atElementBoundary;
  }

  /** Bytes copied aside while waiting for the rest of an element. */
  get copiedBytes(): number {
    return this.copied;
  }

  /** Bytes consumed so far: a measure of parsing work done. */
  get consumedBytes(): number {
    return this.offset;
  }

  /** True once the input turned out not to be parseable WebM. */
  get invalid(): boolean {
    return this.failed;
  }

  push(input: Uint8Array): void {
    if (this.failed || input.length === 0) return;
    let bytes = input;
    if (this.skipRemaining > 0) {
      const skipped = Math.min(this.skipRemaining, bytes.length);
      this.skipRemaining -= skipped;
      this.offset += skipped;
      bytes = bytes.subarray(skipped);
      if (bytes.length === 0) return;
    }
    let buffer = bytes;
    if (this.pending.length > 0) {
      buffer = new Uint8Array(this.pending.length + bytes.length);
      buffer.set(this.pending, 0);
      buffer.set(bytes, this.pending.length);
    }

    let pos = 0;
    while (pos < buffer.length) {
      const idLength = vintLength(buffer[pos]!);
      if (idLength === 0 || idLength > 4) return this.fail(pos);
      if (pos + idLength >= buffer.length) break;
      const sizeLength = vintLength(buffer[pos + idLength]!);
      if (sizeLength === 0) return this.fail(pos);
      const headerLength = idLength + sizeLength;
      if (pos + headerLength > buffer.length) break;

      const id = readUint(buffer.subarray(pos, pos + idLength));
      let size = buffer[pos + idLength]! & (0xff >> sizeLength);
      let unknownSize = size === 0xff >> sizeLength;
      for (let i = 1; i < sizeLength; i += 1) {
        const byte = buffer[pos + idLength + i]!;
        if (byte !== 0xff) unknownSize = false;
        size = size * 256 + byte;
      }

      if (!this.started) {
        const expected = this.options.resumeAtCluster ? ID_CLUSTER : ID_EBML;
        if (id !== expected) return this.fail(pos);
        this.started = true;
      }

      // Close every sized container this element starts at or after, then
      // hold it to the end of the one it is inside.
      const elementStart = this.offset + pos;
      while (
        this.openEnds.length > 0 &&
        elementStart >= this.openEnds[this.openEnds.length - 1]!
      ) {
        this.openEnds.pop();
      }
      const parentEnd = this.openEnds[this.openEnds.length - 1];
      const elementEnd = elementStart + headerLength + (unknownSize ? 0 : size);
      if (parentEnd !== undefined && elementEnd > parentEnd) return this.fail(pos);

      if (CONTAINERS.has(id)) {
        if (id === ID_CLUSTER) this.clusterTimestamp = null;
        pos += headerLength;
        if (!unknownSize) {
          if (this.openEnds.length >= MAX_OPEN_CONTAINERS) return this.fail(pos);
          this.openEnds.push(elementEnd);
          this.declaredEnd = Math.max(this.declaredEnd, elementEnd);
        }
        continue;
      }
      if (unknownSize) return this.fail(pos);

      const payloadStart = pos + headerLength;
      const available = buffer.length - payloadStart;
      if (LEAVES.has(id) && size <= MAX_LEAF_BYTES) {
        if (available < size) break;
        this.readLeaf(id, buffer.subarray(payloadStart, payloadStart + size));
        pos = payloadStart + size;
        continue;
      }
      if (available >= size) {
        pos = payloadStart + size;
      } else {
        this.skipRemaining = size - available;
        pos = buffer.length;
      }
    }
    this.offset += pos;
    if (this.options.oneShot) {
      // A view is enough to tell whether anything was left over.
      this.pending = buffer.subarray(pos);
      return;
    }
    // Copy so a large input buffer is not kept alive by a few leftover bytes.
    this.pending = buffer.slice(pos);
    this.copied += this.pending.length;
  }

  snapshot(): WebmTimeline {
    return {
      mediaEndMs: this.mediaEndMs,
      firstPacketPtsMs: this.firstPacketPtsMs,
      lastPacketPtsMs: this.lastPacketPtsMs,
      lastPacketDurationMs: this.lastPacketDurationMs,
      packetCount: this.packetCount,
      codecId: this.codecId,
      muxingApp: this.muxingApp,
      writingApp: this.writingApp,
    };
  }

  get scaleNs(): number {
    return this.timestampScaleNs;
  }

  private fail(consumed: number): void {
    this.offset += consumed;
    this.failed = true;
    this.pending = new Uint8Array(0);
  }

  private readLeaf(id: number, payload: Uint8Array): void {
    switch (id) {
      case ID_TIMESTAMP_SCALE: {
        const scale = readUint(payload);
        if (scale > 0) this.timestampScaleNs = scale;
        return;
      }
      case ID_MUXING_APP:
        this.muxingApp = decodeText(payload);
        return;
      case ID_WRITING_APP:
        this.writingApp = decodeText(payload);
        return;
      case ID_CODEC_ID:
        this.codecId ??= decodeText(payload);
        return;
      case ID_CLUSTER_TIMESTAMP:
        this.clusterTimestamp = readUint(payload);
        return;
      default:
        this.readBlock(payload);
    }
  }

  private readBlock(payload: Uint8Array): void {
    // A block must at least hold its own header: track number, a 16-bit
    // timestamp and flags. One that does not is not a recording that merely
    // ends early; the stream is malformed, and what came before it must not
    // be reported as the whole.
    const trackLength = payload.length > 0 ? vintLength(payload[0]!) : 0;
    if (trackLength === 0 || payload.length < trackLength + 3) {
      this.failed = true;
      return;
    }
    if (this.clusterTimestamp === null) return;
    const high = payload[trackLength]!;
    const low = payload[trackLength + 1]!;
    const relative = ((high << 8) | low) << 16 >> 16; // signed 16-bit
    const flags = payload[trackLength + 2]!;
    const laced = (flags & 0x06) !== 0;
    const frame = payload.subarray(trackLength + 3);

    const ptsMs =
      ((this.clusterTimestamp + relative) * this.timestampScaleNs) / 1e6;
    // Browser recorders never lace; a laced block's duration is not derivable
    // from its first byte, so it contributes its start only.
    const durationMs =
      !laced && this.codecId === "A_OPUS" ? opusPacketDurationMs(frame) : 0;

    this.packetCount += 1;
    this.firstPacketPtsMs ??= ptsMs;
    this.lastPacketPtsMs = ptsMs;
    this.lastPacketDurationMs = durationMs;
    const endMs = ptsMs + durationMs;
    if (this.mediaEndMs === null || endMs > this.mediaEndMs) {
      this.mediaEndMs = endMs;
    }
  }
}

export function measureWebmTimeline(file: Uint8Array): WebmTimeline {
  const reader = new WebmTimelineReader();
  reader.push(file);
  return reader.snapshot();
}

/**
 * Measures the timeline from the first and last bytes of a file, so a long
 * recording does not have to be read in full. The tail is searched for a
 * Cluster starts from which the rest of the file parses cleanly to its last
 * byte, and needs two that agree. Returns null when that is not possible
 * (fewer than two cluster starts inside the tail, a disagreement, or a file
 * that does not end on an element boundary); read the whole file in order
 * then.
 *
 * The four Cluster ID bytes can occur many times in a crafted tail, each one
 * a candidate that may parse a long way before failing. Total parsing across
 * candidates is capped at a few times the tail's length, so the search stays
 * linear; past the cap it gives up and returns null. Each candidate is read
 * in one shot, so one that stops at an incomplete element costs only what it
 * consumed, not a copy of the rest of the tail. `cost`, when given, receives
 * the bytes parsed and copied.
 *
 * The tail is validated on its own, so it cannot see that a sized Segment in
 * the head declared more than the file holds — whole trailing clusters lost.
 * Pass `fileSize` to have that checked against the head's declared end.
 */
export function measureWebmTimelineFromEnds(
  head: Uint8Array,
  tail: Uint8Array,
  options: {
    fileSize?: number;
    cost?: { parsedBytes: number; copiedBytes: number };
  } = {},
): WebmTimeline | null {
  const { fileSize, cost } = options;
  const headReader = new WebmTimelineReader();
  headReader.push(head);
  const start = headReader.snapshot();
  if (headReader.invalid || start.firstPacketPtsMs === null) return null;
  if (fileSize !== undefined && headReader.declaredEndOffset > fileSize) {
    return null;
  }

  // A candidate is a place where the Cluster ID bytes occur and the rest of
  // the file parses from without leftovers. That alone is not proof of a real
  // cluster start: the same bytes can sit inside a packet and still happen to
  // parse through to the end, carrying a made-up timestamp. So two separate
  // candidates must agree on where the media ends before either is believed.
  let budget = tail.length * TAIL_PARSE_BUDGET_FACTOR;
  let first: WebmTimeline | null = null;
  for (let i = 0; i + CLUSTER_ID_BYTES.length <= tail.length && budget > 0; i += 1) {
    if (
      tail[i] !== CLUSTER_ID_BYTES[0] ||
      tail[i + 1] !== CLUSTER_ID_BYTES[1] ||
      tail[i + 2] !== CLUSTER_ID_BYTES[2] ||
      tail[i + 3] !== CLUSTER_ID_BYTES[3]
    ) {
      continue;
    }
    const tailReader = new WebmTimelineReader({
      resumeAtCluster: true,
      oneShot: true,
      timestampScaleNs: headReader.scaleNs,
      codecId: start.codecId,
    });
    tailReader.push(tail.subarray(i));
    // Every candidate costs something, however little it consumed, so the
    // number of candidates tried is bounded too.
    budget -= tailReader.consumedBytes + CANDIDATE_OVERHEAD_BYTES;
    if (cost) {
      cost.parsedBytes += tailReader.consumedBytes;
      cost.copiedBytes += tailReader.copiedBytes;
    }
    const end = tailReader.snapshot();
    if (!tailReader.atElementBoundary || end.mediaEndMs === null) continue;
    if (first === null) {
      first = end;
      continue;
    }
    if (end.mediaEndMs !== first.mediaEndMs) return null;
    return {
      ...start,
      mediaEndMs: Math.max(end.mediaEndMs, start.mediaEndMs ?? 0),
      lastPacketPtsMs: end.lastPacketPtsMs,
      lastPacketDurationMs: end.lastPacketDurationMs,
      packetCount: null,
    };
  }
  return null;
}
