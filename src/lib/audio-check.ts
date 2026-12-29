// Whether a recording can be played (issue #232). Nothing is published before
// it has passed this check.

import { spawn } from "node:child_process";
import ffmpegStaticPath from "ffmpeg-static";
import { WebmTimelineReader } from "@/lib/webm-timeline";

// How much of a file with damaged structure must be audio. Real recordings,
// silent ones and ones with a chunk missing included, measure 90% or more.
const MIN_AUDIO_SHARE = 0.75;
// What WebM writers add to each packet. Without counting it a silent
// recording, whose packets are a few bytes each, would look mostly empty.
const PACKET_OVERHEAD_BYTES = 6;
const MAX_LOG_CHARS = 64 * 1024;

/**
 * Decodes a whole recording and says whether it is usable audio. Throws if
 * that could not be found out, because the source or ffmpeg failed: the file
 * may then be fine, and the check has to be repeated.
 *
 * ffmpeg's exit code alone is not enough. It also accepts a valid beginning
 * followed by garbage, which it skips. So the file must either parse as WebM
 * to its last byte or, as with a missing chunk, still be mostly audio.
 */
export async function isReadableAudio(
  source: Uint8Array | AsyncIterable<Uint8Array>,
): Promise<boolean> {
  const structure = new WebmTimelineReader();
  let size = 0;

  const ffmpeg = spawn(
    process.env.FFMPEG_PATH ?? ffmpegStaticPath ?? "ffmpeg",
    // "verbose" ends with the number and total size of the packets read.
    ["-hide_banner", "-nostats", "-loglevel", "verbose", "-i", "pipe:0", "-map", "0:a:0", "-f", "null", "-"],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  let log = "";
  ffmpeg.stderr.setEncoding("utf8");
  ffmpeg.stderr.on("data", (text: string) => {
    log = (log + text).slice(-MAX_LOG_CHARS);
  });
  // ffmpeg may stop reading early. Its exit code then says why.
  ffmpeg.stdin.on("error", () => {});
  let closed = false;
  const exit = new Promise<number>((resolve, reject) => {
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code, signal) => {
      if (code === null) reject(new Error(`ffmpeg was stopped by ${signal}`));
      else resolve(code);
    });
  }).finally(() => {
    closed = true;
  });
  // Handled below; this only keeps an early failure from being "unhandled".
  exit.catch(() => {});

  try {
    for await (const bytes of source instanceof Uint8Array ? [source] : source) {
      if (closed) break;
      size += bytes.byteLength;
      structure.push(bytes);
      if (!ffmpeg.stdin.write(bytes)) {
        await Promise.race([
          new Promise((resolve) => ffmpeg.stdin.once("drain", resolve)),
          exit,
        ]);
      }
    }
  } catch (error) {
    ffmpeg.kill("SIGKILL");
    throw error;
  }
  ffmpeg.stdin.end();
  if ((await exit) !== 0) return false;

  const read = /: (\d+) packets read \((\d+) bytes\); (\d+) frames decoded/.exec(log);
  if (!read) throw new Error("ffmpeg did not report what it read");
  const [packets, packetBytes, frames] = read.slice(1).map(Number) as [number, number, number];
  if (frames === 0) return false;
  return (
    structure.atElementBoundary ||
    packetBytes + packets * PACKET_OVERHEAD_BYTES >= size * MIN_AUDIO_SHARE
  );
}
