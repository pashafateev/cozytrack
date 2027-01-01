// @vitest-environment node
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isReadableAudio } from "@/lib/audio-check";

// Issue #232: only audio that ffmpeg can decode may be published.

const dir = path.resolve(__dirname, "fixtures/webm");
const fixture = (name: string) => new Uint8Array(readFileSync(path.join(dir, name)));
const chunkSizes = (name: string) =>
  (JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { chunkSizes: number[] })
    .chunkSizes;

function chunks(name: string): Uint8Array[] {
  const file = fixture(`${name}.webm`);
  let start = 0;
  return chunkSizes(`${name}.json`).map((size) => file.slice(start, (start += size)));
}

function join(parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

/** Bytes that are not WebM, the same on every run. */
function garbage(length: number): Uint8Array {
  let seed = 7;
  return Uint8Array.from({ length }, () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed >> 16;
  });
}

async function* streamed(bytes: Uint8Array, size = 1000) {
  for (let at = 0; at < bytes.length; at += size) yield bytes.slice(at, at + size);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isReadableAudio", () => {
  it.each(["chromium", "webkit", "chromium-remuxed"])(
    "accepts a real %s recording",
    async (name) => {
      const file = fixture(`${name}.webm`);
      await expect(isReadableAudio(file)).resolves.toBe(true);
      await expect(isReadableAudio(streamed(file))).resolves.toBe(true);
    },
  );

  it.each(["chromium", "webkit"])(
    "accepts %s chunks with a gap, but not without the first one",
    async (name) => {
      const parts = chunks(name);
      await expect(isReadableAudio(join(parts.filter((_, i) => i !== 1)))).resolves.toBe(true);
      await expect(isReadableAudio(join(parts.slice(1)))).resolves.toBe(false);
    },
  );

  it("accepts an intact file whose writer left a large unused block in it", async () => {
    // As Android's writer may, where it reserves room for an index.
    const file = fixture("chromium.webm");
    const cluster = Buffer.from(file).indexOf(Buffer.from([0x1f, 0x43, 0xb6, 0x75]));
    const unused = new Uint8Array(30_000);
    // A Void element: its id, a four-byte size, then zeros.
    unused.set([0xec, 0x10, 0, (unused.length - 5) >> 8, (unused.length - 5) & 0xff]);
    await expect(
      isReadableAudio(join([file.slice(0, cluster), unused, file.slice(cluster)])),
    ).resolves.toBe(true);
  });

  it("refuses a valid beginning followed by garbage, which ffmpeg alone accepts", async () => {
    const start = chunks("chromium")[0]!;
    await expect(isReadableAudio(join([start, garbage(40_000)]))).resolves.toBe(false);
  });

  it("refuses intact structure around corrupt audio", async () => {
    const file = fixture("webkit.webm");
    const corrupt = file.slice();
    // Overwrite the payload of every SimpleBlock with a packet Opus cannot hold.
    let blocks = 0;
    for (let at = 0; at + 7 < corrupt.length; at += 1) {
      if (corrupt[at] !== 0xa3 || corrupt[at + 2] !== 0x81) continue;
      const size = corrupt[at + 1]! & 0x7f;
      corrupt.fill(0xff, at + 6, at + 2 + size);
      at += 1 + size;
      blocks += 1;
    }
    expect(blocks).toBeGreaterThan(900);
    await expect(isReadableAudio(corrupt)).resolves.toBe(false);
  });

  it("refuses an empty file and a header with no audio", async () => {
    await expect(isReadableAudio(new Uint8Array())).resolves.toBe(false);
    await expect(isReadableAudio(fixture("chromium.webm").slice(0, 60))).resolves.toBe(false);
  });

  it("gives no verdict when the file cannot be read to its end", async () => {
    async function* broken() {
      yield fixture("chromium.webm").slice(0, 4000);
      throw new Error("connection lost");
    }
    await expect(isReadableAudio(broken())).rejects.toThrow("connection lost");
  });

  it("gives no verdict when ffmpeg cannot run", async () => {
    vi.stubEnv("FFMPEG_PATH", "/nonexistent/ffmpeg");
    await expect(isReadableAudio(fixture("chromium.webm"))).rejects.toThrow();
  });
});
