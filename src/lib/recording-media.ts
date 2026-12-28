// Server-side measurement of a stored recording (issue #142): how long the
// encoded media actually is and which encoder wrote it. Read-only — the stored
// file is never modified.

import {
  getObjectRange,
  trackSegmentRecordingKey,
  trackSegmentSourceRecordingExists,
  trackSegmentSourceRecordingKey,
} from "@/lib/s3";
import {
  WebmTimelineReader,
  measureWebmTimelineFromEnds,
  type WebmTimeline,
} from "@/lib/webm-timeline";

export type ObjectRangeReader = (
  key: string,
  start: number,
  end: number,
  ifMatch?: string,
  signal?: AbortSignal,
) => Promise<{ bytes: Uint8Array; totalSize: number | null; etag?: string }>;

export type MeasureStoredWebmDeps = {
  readRange?: ObjectRangeReader;
  headBytes?: number;
  tailBytes?: number;
  scanChunkBytes?: number;
  maxScanBytes?: number;
  /** Cancels the measurement: checked before, and passed to, every read. */
  signal?: AbortSignal;
};

export type MeasuredRecording = {
  encodedMediaDurationMs: number | null;
  encoderFamily: string | null;
  /**
   * Which stored object was measured: the segment's preserved raw source, or
   * the logical key it first uploads to. Null when nothing was measured.
   */
  measuredFrom: "source" | "logical" | null;
};

// The header and first packets sit well inside 64 kB. A cluster cannot span
// more than 32.767 s (its block timestamps are 16-bit milliseconds), so a 4 MB
// tail holds a cluster start for any speech-bitrate recording.
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 4 * 1024 * 1024;
// When the tail cannot be parsed on its own the file is scanned front to back
// in reads of this size, so memory stays bounded whatever the file holds.
const SCAN_CHUNK_BYTES = 8 * 1024 * 1024;
// Files above this are not scanned at all: the measurement is skipped rather
// than hold up the completion request.
const MAX_SCAN_BYTES = 256 * 1024 * 1024;

/**
 * Timeline of a file read in full, or null unless it parsed cleanly to its
 * last byte. A truncated or damaged file still has a readable prefix, but the
 * duration of that prefix is not the duration of the stored recording.
 */
function wholeFileTimeline(parts: Uint8Array[]): WebmTimeline | null {
  const reader = new WebmTimelineReader();
  for (const part of parts) reader.push(part);
  return reader.atElementBoundary ? reader.snapshot() : null;
}

/**
 * Measures the packet timeline of a stored WebM file. Long recordings are
 * measured from their first and last bytes. If the tail cannot be parsed on
 * its own, the file is scanned in bounded reads; no read ever exceeds the
 * tail or scan chunk size. Every read after the first is pinned to the object
 * version the first one saw. Returns null when the file holds no audio
 * packets, does not parse cleanly to its last byte, or is too large to scan.
 */
export async function measureStoredWebm(
  key: string,
  deps: MeasureStoredWebmDeps = {},
): Promise<WebmTimeline | null> {
  const readObjectRange = deps.readRange ?? getObjectRange;
  const headBytes = deps.headBytes ?? HEAD_BYTES;
  const tailBytes = deps.tailBytes ?? TAIL_BYTES;
  const scanChunkBytes = deps.scanChunkBytes ?? SCAN_CHUNK_BYTES;
  const maxScanBytes = deps.maxScanBytes ?? MAX_SCAN_BYTES;
  const signal = deps.signal;
  const readRange = (start: number, end: number, ifMatch?: string) => {
    signal?.throwIfAborted();
    return readObjectRange(key, start, end, ifMatch, signal);
  };

  const head = await readRange(0, headBytes - 1);
  const totalSize = head.totalSize ?? head.bytes.length;
  const version = head.etag;
  let timeline: WebmTimeline | null = null;

  if (totalSize <= head.bytes.length) {
    timeline = wholeFileTimeline([head.bytes]);
  } else if (totalSize <= headBytes + tailBytes) {
    const rest = await readRange(head.bytes.length, totalSize - 1, version);
    timeline = wholeFileTimeline([head.bytes, rest.bytes]);
  } else {
    const tail = await readRange(totalSize - tailBytes, totalSize - 1, version);
    timeline = measureWebmTimelineFromEnds(head.bytes, tail.bytes, {
      fileSize: totalSize,
    });
    if (!timeline && totalSize <= maxScanBytes) {
      const reader = new WebmTimelineReader();
      reader.push(head.bytes);
      for (
        let start = head.bytes.length;
        start < totalSize && !reader.invalid;
        start += scanChunkBytes
      ) {
        const end = Math.min(start + scanChunkBytes, totalSize) - 1;
        reader.push((await readRange(start, end, version)).bytes);
      }
      timeline = reader.atElementBoundary ? reader.snapshot() : null;
    }
  }

  return timeline && timeline.mediaEndMs !== null ? timeline : null;
}

/**
 * Which encoder produced a recording: the app the file itself names, else the
 * recorder's user agent. Null when neither says.
 */
export function encoderFamily(
  file: Pick<WebmTimeline, "writingApp" | "muxingApp">,
  userAgent: string | null,
): string | null {
  const app = `${file.writingApp ?? ""} ${file.muxingApp ?? ""}`.toLowerCase();
  if (app.includes("webkit")) return "webkit";
  if (app.includes("chrome") || app.includes("chromium")) return "chrome";
  if (app.includes("firefox") || app.includes("mozilla")) return "firefox";
  if (app.includes("lavf") || app.includes("ffmpeg")) return "ffmpeg";

  const ua = userAgent ?? "";
  // Every browser on iOS records through WebKit.
  if (/iPhone|iPad|iPod/.test(ua)) return "webkit";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/(Chrome|Chromium|Edg)\//.test(ua)) return "chrome";
  if (/AppleWebKit\//.test(ua)) return "webkit";
  return null;
}

// No recording runs for a week. Timestamps come from an uploaded file, so a
// larger figure is a malformed file — and one that would overflow the 32-bit
// duration column.
const MAX_MEDIA_DURATION_MS = 7 * 24 * 60 * 60 * 1000;

const NOT_MEASURED: MeasuredRecording = {
  encodedMediaDurationMs: null,
  encoderFamily: null,
  measuredFrom: null,
};

/**
 * Measures one segment's stored recording.
 *
 * The default segment uploads to the logical track key. Before issue #232,
 * materialization overwrote it with the merged track after preserving the raw
 * upload at a separate source key; recovery still stitches to that key. A
 * concurrent recovery can do that while this runs,
 * so the measurement is taken from the source key when it exists, each file's
 * reads are pinned to one object version, and a measurement taken from the
 * logical key is discarded and retaken from the source if the source has
 * appeared in the meantime.
 *
 * A missing, empty or concurrently replaced file yields nulls; other failures
 * throw and the caller decides (completion treats them as "not measured").
 */
export async function measureSegmentRecording(
  sessionId: string,
  trackId: string,
  segmentId: string,
  recorderUserAgent: string | null,
  deps: MeasureStoredWebmDeps = {},
): Promise<MeasuredRecording> {
  const sourceKey = trackSegmentSourceRecordingKey(sessionId, trackId, segmentId);
  const logicalKey = trackSegmentRecordingKey(sessionId, trackId, segmentId);
  const sourceExists = () =>
    trackSegmentSourceRecordingExists(sessionId, trackId, segmentId);

  let timeline: WebmTimeline | null;
  let measuredFrom: "source" | "logical" = "source";
  try {
    if (await sourceExists()) {
      timeline = await measureStoredWebm(sourceKey, deps);
    } else {
      timeline = await measureStoredWebm(logicalKey, deps);
      measuredFrom = "logical";
      if (await sourceExists()) {
        timeline = await measureStoredWebm(sourceKey, deps);
        measuredFrom = "source";
      }
    }
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } })
      ?.$metadata?.httpStatusCode;
    // 404: no artifact (a slot concluded without recording). 416: an empty
    // one. 412: the file was replaced between reads.
    if (status === 404 || status === 416 || status === 412) return NOT_MEASURED;
    throw error;
  }
  if (!timeline) return NOT_MEASURED;
  return { ...describeTimeline(timeline, recorderUserAgent), measuredFrom };
}

/** Measures one stored recording file at a known, immutable key. */
export async function measureRecordingFile(
  key: string,
  recorderUserAgent: string | null,
  deps: MeasureStoredWebmDeps = {},
): Promise<Omit<MeasuredRecording, "measuredFrom">> {
  const timeline = await measureStoredWebm(key, deps);
  return timeline
    ? describeTimeline(timeline, recorderUserAgent)
    : { encodedMediaDurationMs: null, encoderFamily: null };
}

function describeTimeline(
  timeline: WebmTimeline,
  recorderUserAgent: string | null,
): Omit<MeasuredRecording, "measuredFrom"> {
  const durationMs = timeline.mediaEndMs! - (timeline.firstPacketPtsMs ?? 0);
  return {
    encodedMediaDurationMs:
      durationMs > 0 && durationMs <= MAX_MEDIA_DURATION_MS
        ? Math.round(durationMs)
        : null,
    encoderFamily: encoderFamily(timeline, recorderUserAgent),
  };
}
