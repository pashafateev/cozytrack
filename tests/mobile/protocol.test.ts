// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  isHostSender,
  parseControlMessage,
  parseParticipantMetadata,
} from "../../mobile/src/core/control";
import { parseInviteUrl } from "../../mobile/src/core/invite";
import { normalizeOrigin } from "../../mobile/src/core/origin";

const origin = "https://studio.example";

describe("configured mobile API origin", () => {
  it("canonicalizes an absolute HTTPS origin", () => {
    expect(normalizeOrigin("https://studio.example:443/")).toBe(origin);
  });

  it.each([
    "/api",
    "//studio.example",
    "http://studio.example",
    "http://localhost:3001",
    "https://user:secret@studio.example",
    "https://studio.example/path",
    "https://studio.example/?other=1",
    "https://studio.example/#fragment",
    " https://studio.example",
    "https://studio.example\\@other.example",
    "file:///studio.example",
  ])("rejects unsafe configuration %s", (value) => {
    expect(() => normalizeOrigin(value)).toThrow();
  });

  it.each(["localhost", "127.0.0.1", "[::1]", "10.0.2.2", "10.0.3.2"])(
    "permits cleartext %s only in explicit local/emulator development", (host) => {
      const value = `http://${host}:3001`;
      expect(() => normalizeOrigin(value)).toThrow(/HTTPS/);
      expect(normalizeOrigin(value, { allowInsecureDevelopment: true })).toBe(value);
    },
  );

  it.each(["192.168.1.4", "localhost.example", "127.0.0.1.example", "studio.example"])(
    "does not expand the development exception to %s", (host) => {
      expect(() => normalizeOrigin(`http://${host}:3001`, {
        allowInsecureDevelopment: true,
      })).toThrow(/HTTPS/);
    },
  );
});

describe("existing Cozytrack invite URL", () => {
  it("extracts only the opaque token from /join/<token>", () => {
    expect(parseInviteUrl(`${origin}/join/signed.token.value`, origin)).toEqual({
      origin, token: "signed.token.value",
    });
  });

  it("uses the same explicit development-origin rule", () => {
    const local = "http://10.0.2.2:3001";
    expect(() => parseInviteUrl(`${local}/join/token`, local)).toThrow();
    expect(parseInviteUrl(`${local}/join/token`, local, {
      allowInsecureDevelopment: true,
    })).toEqual({ origin: local, token: "token" });
  });

  it.each([
    "https://other.example/join/token",
    "https://studio.example.other.example/join/token",
    "https://studio.example:444/join/token",
    "http://studio.example/join/token",
    "https://studio.example@other.example/join/token",
    "//other.example/join/token",
    "/join/token",
    `${origin}/join/session?token=secret`,
    `${origin}/join/token#fragment`,
    `${origin}/join/token/extra`,
    `${origin}/join/`,
    `${origin}/join/%2fsecret`,
    `${origin}/join/%5csecret`,
    `${origin}/join/%00secret`,
    `${origin}/join/%20`,
    `${origin}/join/%`,
  ])("rejects malformed or cross-origin invite %s", (value) => {
    expect(() => parseInviteUrl(value, origin)).toThrow();
  });
});

describe("platform-neutral room controls", () => {
  it("parses the existing JSON metadata and checks the authenticated sender", () => {
    const metadata = JSON.stringify({ role: "host", participantId: "host", displayName: "Host" });
    expect(parseParticipantMetadata(metadata)).toEqual({
      role: "host", participantId: "host", displayName: "Host",
    });
    expect(isHostSender({ identity: "host", metadata })).toBe(true);
    expect(isHostSender({ identity: "guest", metadata })).toBe(false);
    expect(isHostSender({ identity: "host", metadata: '{"role":"host"}' })).toBe(true);
  });

  it.each([undefined, "", "host", "{bad", "null", "[]", '{"role":"HOST"}', '{"role":"guest"}'])(
    "rejects missing, malformed or non-host metadata %s", (metadata) => {
      expect(isHostSender({ identity: "host", metadata })).toBe(false);
    },
  );

  it("parses start/stop/status without depending on room or native objects", () => {
    const start = {
      type: "recording_start", takeId: "take-1", sessionStartedAt: "2026-08-01T12:00:00.000Z",
    };
    expect(parseControlMessage(JSON.stringify(start))).toEqual(start);
    expect(parseControlMessage({ type: "recording_stop" })).toEqual({ type: "recording_stop" });
    expect(parseControlMessage({
      type: "recording_status", state: "failed", reason: "microphone unavailable",
    })).toEqual({
      type: "recording_status", state: "failed", reason: "microphone unavailable",
    });
  });

  it.each([
    null, [], "not JSON", { type: "unknown" },
    { type: "recording_start" },
    { type: "recording_start", sessionStartedAt: "not a date" },
    { type: "recording_start", sessionStartedAt: "2026-08-01T12:00:00Z", takeId: "" },
    { type: "recording_status", state: "complete" },
    { type: "recording_status", state: "recording", sessionStartedAt: 42 },
    { type: "recording_status", state: "failed", reason: {} },
  ])("rejects invalid control %#", (value) => {
    expect(parseControlMessage(value)).toBeNull();
  });
});
