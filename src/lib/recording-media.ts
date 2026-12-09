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
  measureWebmTimeline,
  measureWebmTimelineFromEnds,
  type WebmTimeline,
} from "@/lib/webm-timeline";

export type ObjectRangeReader = (
  key: string,
  start: number,
  end: number,
) => Promise<{ bytes: Uint8Array; totalSize: number | null }>;

export type MeasureStoredWebmDeps = {
  readRange?: ObjectRangeReader;
  headBytes?: number;
  tailBytes?: number;
};

export type MeasuredRecording = {
  encodedMediaDurationMs: number | null;
  encoderFamily: string | null;
};

// The header and first packets sit well inside 64 kB. A cluster cannot span
// more than 32.767 s (its block timestamps are 16-bit milliseconds), so a 4 MB
// tail holds a cluster start for any speech-bitrate recording.
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 4 * 1024 * 1024;
// Above this, the whole-file fallback is skipped rather than risked in memory.
const MAX_FULL_READ_BYTES = 1024 * 1024 * 1024;

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Measures the packet timeline of a stored WebM file. Long recordings are
 * measured from their first and last bytes; the whole file is read only when
 * it is small or its tail cannot be parsed on its own. Returns null when the
 * file holds no audio packets.
 */
export async function measureStoredWebm(
  key: string,
  deps: MeasureStoredWebmDeps = {},
): Promise<WebmTimeline | null> {
  const readRange = deps.readRange ?? getObjectRange;
  const headBytes = deps.headBytes ?? HEAD_BYTES;
  const tailBytes = deps.tailBytes ?? TAIL_BYTES;

  const head = await readRange(key, 0, headBytes - 1);
  const totalSize = head.totalSize ?? head.bytes.length;
  let timeline: WebmTimeline | null = null;

  if (totalSize <= head.bytes.length) {
    timeline = measureWebmTimeline(head.bytes);
  } else if (totalSize <= headBytes + tailBytes) {
    const rest = await readRange(key, head.bytes.length, totalSize - 1);
    timeline = measureWebmTimeline(concat(head.bytes, rest.bytes));
  } else {
    const tail = await readRange(key, totalSize - tailBytes, totalSize - 1);
    timeline = measureWebmTimelineFromEnds(head.bytes, tail.bytes);
    if (!timeline && totalSize <= MAX_FULL_READ_BYTES) {
      const whole = await readRange(key, 0, totalSize - 1);
      timeline = measureWebmTimeline(whole.bytes);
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

/**
 * Measures one segment's stored recording. Prefers the preserved raw source:
 * for the default segment of a multi-segment track, the logical key can hold
 * the remuxed whole-track file instead.
 *
 * A missing or unreadable file yields nulls; other failures throw and the
 * caller decides (completion treats them as "not measured").
 */
export async function measureSegmentRecording(
  sessionId: string,
  trackId: string,
  segmentId: string,
  recorderUserAgent: string | null,
  deps: MeasureStoredWebmDeps = {},
): Promise<MeasuredRecording> {
  const key = (await trackSegmentSourceRecordingExists(sessionId, trackId, segmentId))
    ? trackSegmentSourceRecordingKey(sessionId, trackId, segmentId)
    : trackSegmentRecordingKey(sessionId, trackId, segmentId);

  let timeline: WebmTimeline | null;
  try {
    timeline = await measureStoredWebm(key, deps);
  } catch (error) {
    const status = (error as { $metadata?: { httpStatusCode?: number } })
      ?.$metadata?.httpStatusCode;
    // No artifact (a slot concluded without recording) or an empty one.
    if (status === 404 || status === 416) {
      return { encodedMediaDurationMs: null, encoderFamily: null };
    }
    throw error;
  }
  if (!timeline) return { encodedMediaDurationMs: null, encoderFamily: null };

  const durationMs = timeline.mediaEndMs! - (timeline.firstPacketPtsMs ?? 0);
  return {
    encodedMediaDurationMs: durationMs > 0 ? Math.round(durationMs) : null,
    encoderFamily: encoderFamily(timeline, recorderUserAgent),
  };
}
