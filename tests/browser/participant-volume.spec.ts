import { expect, test, type Page } from "@playwright/test";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import ffmpegStaticPath from "ffmpeg-static";
import { spawn } from "node:child_process";

// The listening volume must never reach a saved recording. Two people record a
// steady tone in the real app while each drags the other between 0 and 100%;
// both stored files must hold one constant level throughout.

const TONE_GAIN = 0.08;
const EXPECTED_RMS = TONE_GAIN / Math.SQRT2;
const SAMPLE_RATE = 48_000;

const db = new PrismaClient();
let sessionId: string | undefined;

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for browser smoke tests`);
  return value;
}

function s3Client() {
  return new S3Client({
    region: requiredEnv("AWS_REGION"),
    endpoint: process.env.S3_ENDPOINT,
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
    credentials: {
      accessKeyId: requiredEnv("AWS_ACCESS_KEY_ID"),
      secretAccessKey: requiredEnv("AWS_SECRET_ACCESS_KEY"),
    },
  });
}

test.beforeAll(() => {
  if (process.env.COZYTRACK_BROWSER_SMOKE_TEST !== "1") {
    throw new Error("Set COZYTRACK_BROWSER_SMOKE_TEST=1 to run browser smoke tests");
  }
  if (!/(ci|test|local)/i.test(requiredEnv("S3_BUCKET_NAME"))) {
    throw new Error("Refusing to use a non-test bucket");
  }
  if (!/(localhost|127\.0\.0\.1)/.test(requiredEnv("DATABASE_URL"))) {
    throw new Error("Browser smoke tests require a local DATABASE_URL");
  }
});

test.afterEach(async () => {
  if (!sessionId) return;
  await db.recordingTakeParticipantStatus.deleteMany({
    where: { take: { sessionId } },
  });
  await db.recordingTake.deleteMany({ where: { sessionId } });
  await db.track.deleteMany({ where: { sessionId } });
  await db.session.deleteMany({ where: { id: sessionId } });

  const Bucket = requiredEnv("S3_BUCKET_NAME");
  const listed = await s3Client().send(
    new ListObjectsV2Command({ Bucket, Prefix: `sessions/${sessionId}/` }),
  );
  const Objects = (listed.Contents ?? []).map(({ Key }) => ({ Key: Key! }));
  if (Objects.length > 0) {
    await s3Client().send(new DeleteObjectsCommand({ Bucket, Delete: { Objects } }));
  }
  sessionId = undefined;
});

test.afterAll(() => db.$disconnect());

async function installToneMicrophone(page: Page) {
  await page.addInitScript((gainValue) => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      writable: true,
      value: async () => {
        const context = new AudioContext({ sampleRate: 48_000 });
        const destination = new MediaStreamAudioDestinationNode(context, {
          channelCount: 1,
        });
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.frequency.value = 440;
        gain.gain.value = gainValue;
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        return destination.stream;
      },
    });
  }, TONE_GAIN);
}

async function join(page: Page, name: string) {
  await page.getByPlaceholder("Enter your name").fill(name);
  await page.getByRole("button", { name: "Join Studio" }).click();
  const builtInMic = page.getByRole("button", {
    name: /continue with built-in mic/i,
  });
  if (await builtInMic.isVisible().catch(() => false)) await builtInMic.click();
}

/** Playback level of the one remote person's live audio. */
async function expectPlaybackVolume(page: Page, volume: number) {
  await expect
    .poll(() =>
      page.evaluate(() =>
        Array.from(document.querySelectorAll("audio"))
          .filter((el) =>
            (el.srcObject as MediaStream | null)
              ?.getAudioTracks()
              .some((track) => track.readyState === "live"),
          )
          .map((el) => (el.muted ? 0 : el.volume)),
      ),
    )
    .toEqual([volume]);
}

async function setVolume(page: Page, name: string, percent: number) {
  await page.getByRole("slider", { name: `Volume for ${name}` }).fill(String(percent));
  await expectPlaybackVolume(page, percent / 100);
}

function decode(file: Buffer): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(
      process.env.FFMPEG_PATH ?? ffmpegStaticPath ?? "ffmpeg",
      ["-v", "error", "-i", "pipe:0", "-f", "f32le", "-ac", "1", "-ar", String(SAMPLE_RATE), "pipe:1"],
    );
    const chunks: Buffer[] = [];
    let stderr = "";
    ffmpeg.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    ffmpeg.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg exited ${code}: ${stderr}`));
      const bytes = new Uint8Array(Buffer.concat(chunks));
      resolve(new Float32Array(bytes.buffer, 0, Math.floor(bytes.length / 4)));
    });
    ffmpeg.stdin.on("error", () => {});
    ffmpeg.stdin.end(file);
  });
}

/** RMS of each 100 ms window, without the encoder's edges. */
function windowLevels(samples: Float32Array): number[] {
  const size = SAMPLE_RATE / 10;
  const levels: number[] = [];
  for (let start = 0; start + size <= samples.length; start += size) {
    let squares = 0;
    for (let i = start; i < start + size; i += 1) squares += samples[i] ** 2;
    levels.push(Math.sqrt(squares / size));
  }
  return levels.slice(3, -3);
}

test("moving the listening volume never changes the saved recording level", async ({
  page: host,
  browser,
}) => {
  const guestContext = await browser.newContext({ permissions: ["microphone"] });
  const guest = await guestContext.newPage();
  await installToneMicrophone(host);
  await installToneMicrophone(guest);

  await host.goto("/signin?return_to=/");
  await host.getByLabel("Password").fill(requiredEnv("HOST_PASSWORD"));
  await host.getByRole("button", { name: "Sign in" }).click();
  await host.getByPlaceholder(/Name this session/).fill(`Volume ${Date.now()}`);
  await host.getByRole("button", { name: /Record/ }).click();
  await expect(host).toHaveURL(/\/studio\/[^/]+$/);
  sessionId = host.url().split("/studio/")[1];
  await join(host, "Tone Host");

  const invite = await host.request.post(
    new URL(`/api/sessions/${sessionId}/invite`, host.url()).toString(),
  );
  await guest.goto(((await invite.json()) as { url: string }).url);
  await guest.getByLabel("Your name").fill("Tone Guest");
  await guest.getByRole("button", { name: "Join session" }).click();
  await join(guest, "Tone Guest");

  await expectPlaybackVolume(host, 1);
  await expectPlaybackVolume(guest, 1);
  await host.getByRole("button", { name: /Tone Guest/ }).click();
  await guest.getByRole("button", { name: /Tone Host/ }).click();

  await host.getByRole("button", { name: "Start recording" }).click();
  await expect(host.getByRole("button", { name: "Stop recording" })).toBeVisible();
  await expect(guest.getByLabel("Recording in progress")).toBeVisible();
  // The click on Start closed the host's popup; the guest's is still open.
  await host.getByRole("button", { name: /Tone Guest/ }).click();

  for (const percent of [0, 100, 30, 0, 100, 0]) {
    await setVolume(host, "Tone Guest", percent);
    await setVolume(guest, "Tone Host", percent);
    await host.waitForTimeout(1_000);
    // Turning someone down must not flatten their meter: it shows what they
    // are sending, not how loud you play it.
    await expect
      .poll(() =>
        host
          .getByRole("button", { name: /Tone Guest/ })
          .locator("span.h-full")
          .evaluate((bar) => parseFloat((bar as HTMLElement).style.width)),
      )
      .toBeGreaterThan(15);
  }

  // The popup stays fully on screen in a phone-width window.
  await guest.setViewportSize({ width: 360, height: 740 });
  const popup = guest.getByRole("group", { name: "Listening volume for Tone Host" });
  await expect
    .poll(async () => {
      const box = await popup.boundingBox();
      return box !== null && box.x >= 0 && box.x + box.width <= 360;
    })
    .toBe(true);

  await host.getByRole("button", { name: "Stop recording" }).click();
  await expect
    .poll(
      () => db.track.count({ where: { sessionId, status: "complete" } }),
      { timeout: 45_000 },
    )
    .toBe(2);

  const tracks = await db.track.findMany({ where: { sessionId } });
  for (const track of tracks) {
    const object = await s3Client().send(
      new GetObjectCommand({ Bucket: requiredEnv("S3_BUCKET_NAME"), Key: track.s3Key! }),
    );
    const levels = windowLevels(
      await decode(Buffer.from(await object.Body!.transformToByteArray())),
    );
    const min = Math.min(...levels);
    const max = Math.max(...levels);
    console.log(
      `${track.participantName}: ${levels.length} windows, RMS ${min.toFixed(4)}-${max.toFixed(4)}, expected ${EXPECTED_RMS.toFixed(4)}`,
    );
    expect(levels.length).toBeGreaterThan(50);
    expect(min).toBeGreaterThan(EXPECTED_RMS * 0.95);
    expect(max).toBeLessThan(EXPECTED_RMS * 1.05);
  }

  // Both ended on 0%. LiveKit alone would play a rejoined person at full level.
  await guest.reload();
  await join(guest, "Tone Guest");
  await expect(guest.getByTestId("volume-mark")).toBeVisible();
  await expectPlaybackVolume(guest, 0);
  // The host sees the same person come back on a new track.
  await expectPlaybackVolume(host, 0);

  await guestContext.close();
});
