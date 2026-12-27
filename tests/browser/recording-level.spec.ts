import { expect, test, type Browser, type ElementHandle, type Page } from "@playwright/test";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import ffmpegStaticPath from "ffmpeg-static";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { AUTH_COOKIES, issueHostSessionCookie } from "../../src/lib/auth";

// Invariant: nothing in the studio UI can change the level of a saved recording.
//
// A host and a guest record a steady tone in the real app while its controls are
// used; both stored files must hold that one level throughout. The second test
// finds the controls on screen by itself, so a control added later is covered
// without anyone remembering to list it here.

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

/**
 * RMS of each 100 ms window, without the encoder's edges.
 *
 * Each value is the median of three neighbours. A busy CI machine can drop a few
 * milliseconds of the synthetic tone, denting one window; every control is held
 * for at least 250 ms, so a level it changed still shows.
 */
function windowLevels(samples: Float32Array): number[] {
  const size = SAMPLE_RATE / 10;
  const levels: number[] = [];
  for (let start = 0; start + size <= samples.length; start += size) {
    let squares = 0;
    for (let i = start; i < start + size; i += 1) squares += samples[i] ** 2;
    levels.push(Math.sqrt(squares / size));
  }
  return levels
    .slice(3, -3)
    .map((_, i, all) => all.slice(Math.max(0, i - 1), i + 2).sort((a, b) => a - b)[1]);
}

/** Host and guest, each with a steady tone for a mic, joined and audible. */
async function openTwoPersonStudio(host: Page, browser: Browser) {
  const guestContext = await browser.newContext({ permissions: ["microphone"] });
  const guest = await guestContext.newPage();
  await installToneMicrophone(host);
  await installToneMicrophone(guest);

  // Signed in directly: the sign-in page allows 10 attempts per 10 minutes, and
  // the rest of the suite needs them.
  await host.context().addCookies([
    {
      name: AUTH_COOKIES.host,
      value: await issueHostSessionCookie(),
      url: test.info().project.use.baseURL!,
    },
  ]);
  await host.goto("/");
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

  return { guest, guestContext };
}

async function startRecording(host: Page, guest: Page) {
  await host.getByRole("button", { name: "Start recording" }).click();
  await expect(host.getByRole("button", { name: "Stop recording" })).toBeVisible();
  await expect(guest.getByLabel("Recording in progress")).toBeVisible();
}

async function stopAndExpectConstantLevel(host: Page) {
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
    expect(levels.length).toBeGreaterThan(30);
    expect(min).toBeGreaterThan(EXPECTED_RMS * 0.95);
    expect(max).toBeLessThan(EXPECTED_RMS * 1.05);
  }
}

const CONTROLS =
  'button, input, select, textarea, a[href], [role="button"], [role="slider"], [role="switch"]';

/** The only controls the sweep leaves alone, each for the reason given. */
const NOT_SWEPT = [
  // Start and end the recording under test.
  /^Start recording$/,
  /^Stop recording$/,
  // Chooses which inputs are recorded; only available before a recording.
  /^Additional channel$/,
  // The logo links out of the studio.
  /^cozytrack$/,
];

/**
 * Operates every reachable control in the studio, including any that appear
 * along the way (popups, menus, toggled labels), and returns their names.
 */
async function operateEveryControl(page: Page): Promise<string[]> {
  const seen: string[] = [];
  const operated = new Set<string>();
  const sweep = `swept-${randomUUID()}`;
  const latest = new Map<string, ElementHandle<HTMLElement>>();
  // A control used under another label (Mute, then Unmute) counts as used; one
  // that vanished before it was ever used does not.
  const missed = async () => {
    const names: string[] = [];
    for (const name of seen) {
      if (operated.has(name)) continue;
      const used = await latest.get(name)!.evaluate((el, mark) => mark in el, sweep);
      if (!used) names.push(name);
    }
    return names;
  };
  const openMenus = page.locator('[data-chrome] [aria-expanded="true"]');

  // Start closed, so using a menu button reveals its contents.
  while ((await openMenus.count()) > 0) await openMenus.first().click();

  for (;;) {
    const reachable = new Map<string, ElementHandle<HTMLElement>>();
    const handles = (await page
      .locator("[data-chrome]")
      .locator(CONTROLS)
      .elementHandles()) as ElementHandle<HTMLElement>[];
    for (const handle of handles) {
      const name = await handle.evaluate((el) => {
        const box = el.getBoundingClientRect();
        const top = document.elementFromPoint(
          box.x + box.width / 2,
          box.y + box.height / 2,
        );
        if (!el.isConnected || !top || !el.contains(top)) return null;
        if ((el as HTMLButtonElement).disabled) return null;
        // Digits vary (percentages, clocks) without making a new control.
        return (el.getAttribute("aria-label") ?? el.textContent ?? "")
          .replace(/\d+/g, "#")
          .trim();
      });
      if (name === null || NOT_SWEPT.some((skip) => skip.test(name))) continue;
      reachable.set(name, handle);
      latest.set(name, handle);
      if (!seen.includes(name)) seen.push(name);
    }

    // Newest first, so a popup is used up before a click elsewhere closes it.
    const next = [...seen]
      .reverse()
      .find((name) => reachable.has(name) && !operated.has(name));
    if (next === undefined) {
      // An open menu can cover other controls: close it and look again.
      if ((await missed()).length === 0) break;
      if ((await openMenus.count()) === 0) break;
      await openMenus.first().click({ timeout: 5_000 });
      continue;
    }

    const handle = reachable.get(next)!;
    operated.add(next);
    const kind = await handle.evaluate((el, mark) => {
      Object.assign(el, { [mark]: true });
      return el instanceof HTMLInputElement
        ? `input:${el.type}`
        : el.tagName.toLowerCase();
    }, sweep);
    if (kind === "input:range") {
      const { min, max } = await handle.evaluate((el) => {
        const { min, max } = el as HTMLInputElement;
        return { min: min || "0", max: max || "100" };
      });
      for (const value of [min, max, min]) {
        await handle.fill(value);
        await page.waitForTimeout(250);
      }
    } else if (["button", "input:checkbox", "input:radio"].includes(kind)) {
      await handle.click({ timeout: 5_000 });
      await page.waitForTimeout(250);
    } else {
      throw new Error(
        `Teach operateEveryControl how to use "${next}" (${kind}), so the recording-level invariant covers it`,
      );
    }
  }

  expect(await missed(), "controls never used").toEqual([]);
  return [...operated];
}

test("moving the listening volume never changes the saved recording level", { tag: "@recording-level" }, async ({
  page: host,
  browser,
}) => {
  const { guest, guestContext } = await openTwoPersonStudio(host, browser);

  await host.getByRole("button", { name: /Tone Guest/ }).click();
  await guest.getByRole("button", { name: /Tone Host/ }).click();

  await startRecording(host, guest);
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

  await stopAndExpectConstantLevel(host);

  // Both ended on 0%. LiveKit alone would play a rejoined person at full level.
  await guest.reload();
  await join(guest, "Tone Guest");
  await expect(guest.getByTestId("volume-mark")).toBeVisible();
  await expectPlaybackVolume(guest, 0);
  // The host sees the same person come back on a new track.
  await expectPlaybackVolume(host, 0);

  await guestContext.close();
});

test("no studio control changes the saved recording level", { tag: "@recording-level" }, async ({
  page: host,
  browser,
}) => {
  const { guest, guestContext } = await openTwoPersonStudio(host, browser);

  // Before recording too: a control left changed must not carry into the take.
  await Promise.all([operateEveryControl(host), operateEveryControl(guest)]);
  await startRecording(host, guest);
  const [hostControls, guestControls] = await Promise.all([
    operateEveryControl(host),
    operateEveryControl(guest),
  ]);
  console.log(`host: ${hostControls.join(" | ")}`);
  console.log(`guest: ${guestControls.join(" | ")}`);

  // Guards the sweep itself: finding nothing must not count as passing.
  expect(hostControls).toEqual(
    expect.arrayContaining([
      "Mute microphone",
      "Unmute microphone",
      "Monitor",
      "Monitor volume",
      "Volume for Tone Guest",
      "Mute Tone Guest for you",
      "Switch to full quality",
      "Switch to bandwidth-saving",
    ]),
  );
  expect(guestControls).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^Mute microphone/),
      expect.stringMatching(/^Unmute microphone/),
      "Monitor my mic",
      "Monitor volume",
      "Volume for Tone Host",
      "Mute Tone Host for you",
      "Switch to full quality",
      "Switch to bandwidth-saving",
    ]),
  );

  await stopAndExpectConstantLevel(host);
  await guestContext.close();
});
