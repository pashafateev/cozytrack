import { expect, test } from "@playwright/test";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import ffmpegStaticPath from "ffmpeg-static";
import ts from "typescript";

// Regression guard for issue #216: the final recording must contain the tail
// of the take wherever stop() lands inside the 5 s timeslice.

const TIME_SLICE_MS = 5000;
// Stop points chosen to land early, mid and late in a timeslice, and just
// after a timeslice boundary.
const STOP_AFTER_MS = [1300, 3700, 5200, 7900];
const TOLERANCE_MS = 200;
const ORIGIN = "http://localhost:4173";

type Capture = {
  stopAfterMs: number;
  captureMs: number;
  mimeType: string;
  base64: string;
};

async function recorderModuleSource(): Promise<string> {
  const source = await readFile(
    path.resolve(__dirname, "../../src/lib/recorder.ts"),
    "utf8",
  );
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
}

/** Decodes the file and counts samples: the media duration actually stored. */
function decodedDurationMs(file: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(
      process.env.FFMPEG_PATH ?? ffmpegStaticPath ?? "ffmpeg",
      ["-v", "error", "-i", "pipe:0", "-f", "s16le", "-ac", "1", "-ar", "48000", "pipe:1"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let bytes = 0;
    let stderr = "";
    ffmpeg.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
    });
    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`ffmpeg exited ${code}: ${stderr}`));
        return;
      }
      resolve((bytes / 2 / 48000) * 1000);
    });
    ffmpeg.stdin.on("error", () => {});
    ffmpeg.stdin.end(file);
  });
}

test("final recording covers the capture wherever stop lands in the timeslice", async ({
  page,
  browserName,
}) => {
  const moduleSource = await recorderModuleSource();
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/recorder.js") {
      await route.fulfill({ contentType: "text/javascript", body: moduleSource });
      return;
    }
    await route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><button id="go">go</button>',
    });
  });
  await page.goto(`${ORIGIN}/`);

  const supported = await page.evaluate(
    () =>
      typeof MediaRecorder !== "undefined" &&
      (MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ||
        MediaRecorder.isTypeSupported("audio/webm")),
  );
  // Playwright's Linux WebKit build cannot record WebM, and that is the only
  // combination allowed to skip. Anywhere else a missing recorder must fail:
  // a silent skip on macOS would leave the Safari engine, where issue #216
  // was found, unverified while CI stays green.
  test.skip(
    !supported && browserName === "webkit" && process.platform === "linux",
    "Playwright's Linux WebKit cannot record WebM audio with MediaRecorder",
  );
  expect(supported, "this browser must record WebM audio with MediaRecorder").toBe(true);

  // All stop points record the same synthetic tone at once, each through its
  // own recorder, started from a real click so the audio context may run.
  await page.evaluate(
    ({ stopAfterMs, timeSliceMs }) => {
      const run = async (): Promise<unknown[]> => {
        const { CozyRecorder } = await import("/recorder.js" as string);
        const context = new AudioContext();
        await context.resume();
        const oscillator = context.createOscillator();
        oscillator.frequency.value = 440;
        const gain = context.createGain();
        gain.gain.value = 0.2;
        const destination = context.createMediaStreamDestination();
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        // Let the graph produce audio before any recorder starts.
        await new Promise((resolve) => setTimeout(resolve, 300));

        return Promise.all(
          stopAfterMs.map(async (afterMs: number) => {
            const recorder = new CozyRecorder(destination.stream);
            await recorder.start(timeSliceMs);
            const startedAt = performance.now();
            await new Promise((resolve) => setTimeout(resolve, afterMs));
            const captureMs = performance.now() - startedAt;
            const blob: Blob = await recorder.stop();
            const bytes = new Uint8Array(await blob.arrayBuffer());
            let binary = "";
            for (let i = 0; i < bytes.length; i += 0x8000) {
              binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            }
            return {
              stopAfterMs: afterMs,
              captureMs,
              mimeType: blob.type,
              base64: btoa(binary),
            };
          }),
        );
      };
      const state = window as unknown as { captures?: Promise<unknown[]> };
      document.getElementById("go")!.addEventListener("click", () => {
        state.captures = run();
      });
    },
    { stopAfterMs: STOP_AFTER_MS, timeSliceMs: TIME_SLICE_MS },
  );
  await page.click("#go");
  const captures = (await page.evaluate(
    () => (window as unknown as { captures: Promise<unknown[]> }).captures,
  )) as Capture[];

  expect(captures).toHaveLength(STOP_AFTER_MS.length);
  for (const capture of captures) {
    const mediaMs = await decodedDurationMs(Buffer.from(capture.base64, "base64"));
    const deltaMs = mediaMs - capture.captureMs;
    console.log(
      `stop@${capture.stopAfterMs}ms ${capture.mimeType}: capture ${capture.captureMs.toFixed(0)} ms, media ${mediaMs.toFixed(0)} ms, delta ${deltaMs.toFixed(0)} ms`,
    );
    expect(
      Math.abs(deltaMs),
      `stop at ${capture.stopAfterMs} ms: media ${mediaMs.toFixed(0)} ms vs capture ${capture.captureMs.toFixed(0)} ms`,
    ).toBeLessThanOrEqual(TOLERANCE_MS);
  }
});
