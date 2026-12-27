// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import type {
  GuestIdentity,
  HttpRequest,
  HttpResponse,
  RecordingIdentity,
} from "../../mobile/src/core/contracts";
import { HttpSessionApi, SessionApiError } from "../../mobile/src/core/session-api";

const origin = "https://studio.example";
const uuid = "00000000-0000-4000-8000-000000000001";
const startedAt = "2026-08-01T12:00:00.000Z";
const guest: GuestIdentity = {
  role: "guest", sessionId: "session-1", participantId: "guest_1", name: "Guest",
};
const identity: RecordingIdentity = {
  origin, sessionId: guest.sessionId, takeId: "take-1", sessionStartedAt: startedAt,
  trackId: "logical-track", segmentId: uuid, participantId: guest.participantId,
  participantName: guest.name, recordingToken: "recording-secret",
};
const target = {
  url: "https://storage.example/recording.webm?signature=secret",
  key: "recording.webm", trackId: identity.trackId, segmentId: identity.segmentId,
};
const take = {
  id: "take-1", sessionId: guest.sessionId, startedAt, stoppedAt: null, status: "recording",
};

function response(body: unknown, status = 200, extras: Partial<HttpResponse> = {}): HttpResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body, ...extras };
}

function setup(body: unknown = {}, options: { origin?: string; allowInsecureDevelopment?: boolean } = {}) {
  const fetch = vi.fn(async (url: string, _request: HttpRequest) =>
    response(new URL(url).pathname === "/api/auth/me" ? guest : body));
  const api = new HttpSessionApi({ origin, ...options, fetch });
  return { api, fetch };
}

describe("native-cookie guest SessionApi", () => {
  it("accepts the actual invite, then verifies the cookie principal is a guest", async () => {
    const { api, fetch } = setup({ ok: true, sessionId: guest.sessionId });
    expect(await api.acceptInvite(`${origin}/join/invite-secret`, " Guest ")).toEqual(guest);
    expect(fetch.mock.calls[0]).toEqual([
      `${origin}/api/auth/accept-invite`,
      {
        method: "POST", credentials: "include", redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "invite-secret", name: "Guest" }),
      },
    ]);
    expect(fetch.mock.calls[1][0]).toBe(`${origin}/api/auth/me?sessionId=session-1`);
    expect(fetch.mock.calls.every(([, request]) =>
      request.credentials === "include" && request.redirect === "error" &&
      !Object.keys(request.headers).some((key) => /cookie/i.test(key)))).toBe(true);
  });

  it("rejects an invite from a second origin before sending any credentials", async () => {
    const { api, fetch } = setup();
    await expect(api.acceptInvite("https://other.example/join/secret", "Guest")).rejects.toThrow(/origin/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([{ role: "host", participantId: "host" }, { role: null }, {
    ...guest, sessionId: "different-session",
  }])("rejects non-guest or mis-scoped /me principal %# before room admission", async (principal) => {
    const { api, fetch } = setup();
    fetch.mockResolvedValue(response(principal));
    await expect(api.getLiveKitToken(guest.sessionId, guest.name)).rejects.toBeInstanceOf(SessionApiError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toContain("/api/auth/me?");
  });

  it("does not proceed when accepted cookies still resolve to a host", async () => {
    const { api, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ ok: true, sessionId: guest.sessionId }))
      .mockResolvedValueOnce(response({ role: "host", participantId: "host" }));
    await expect(api.acceptInvite(`${origin}/join/secret`, "Guest")).rejects.toThrow(/guest session/);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("requests a LiveKit token but does not invent a server URL", async () => {
    const { api, fetch } = setup({ token: "livekit-token" });
    expect(await api.getLiveKitToken(guest.sessionId, guest.name)).toBe("livekit-token");
    expect(fetch.mock.calls[1][0]).toBe(`${origin}/api/livekit-token`);
    expect(JSON.parse(fetch.mock.calls[1][1].body!)).toEqual({
      roomName: guest.sessionId, participantName: guest.name,
    });
  });

  it("reports only its guest status with PATCH, not host take mutation", async () => {
    const { api, fetch } = setup({ participantStatus: {} });
    await api.reportStatus(guest.sessionId, { takeId: take.id, recordingStatus: "recording" });
    expect(fetch.mock.calls[1]).toEqual([
      `${origin}/api/sessions/session-1/recording-state`,
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ takeId: take.id, recordingStatus: "recording" }),
      }),
    ]);
  });

  it("encodes the complete session id as one path segment", async () => {
    const sessionId = "s/../other?admin=1";
    const { api, fetch } = setup();
    fetch.mockImplementation(async (url) => response(new URL(url).pathname === "/api/auth/me"
      ? { ...guest, sessionId }
      : { active: false, sessionStartedAt: null, take: null }));
    await api.getRecordingState(sessionId);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${origin}/api/auth/me?sessionId=${encodeURIComponent(sessionId)}`,
      `${origin}/api/sessions/${encodeURIComponent(sessionId)}/recording-state`,
    ]);
  });

  it("binds initial presign to the host-created take and uses returned logical track/segment", async () => {
    const { api, fetch } = setup({ ...target, recordingToken: "scoped-token" });
    expect(await api.beginRecording({
      sessionId: guest.sessionId, takeId: take.id, sessionStartedAt: startedAt,
      trackId: uuid, participantName: guest.name,
    })).toEqual({ ...target, recordingToken: "scoped-token" });
    expect(JSON.parse(fetch.mock.calls[1][1].body!)).toEqual({
      sessionId: guest.sessionId, takeId: take.id, sessionStartedAt: startedAt,
      trackId: uuid, participantName: guest.name, partNumber: 0,
    });
    expect(fetch.mock.calls[1][1].credentials).toBe("include");
    expect(fetch.mock.calls[1][1].headers).not.toHaveProperty("X-Cozytrack-Recording-Token");
  });

  it.each([
    { ...target },
    { ...target, segmentId: "someone-elses-segment", recordingToken: "secret" },
    { ...target, url: "http://storage.example/media", recordingToken: "secret" },
  ])("fails closed on invalid initial upload target %#", async (body) => {
    const { api } = setup(body);
    await expect(api.beginRecording({
      sessionId: guest.sessionId, takeId: take.id, sessionStartedAt: startedAt,
      trackId: uuid, participantName: guest.name,
    })).rejects.toThrow();
  });

  it("GETs authoritative state with guest credentials", async () => {
    const state = { active: true, sessionStartedAt: startedAt, take };
    const { api, fetch } = setup(state);
    expect(await api.getRecordingState(guest.sessionId)).toEqual(state);
    expect(fetch.mock.calls[1][1]).toMatchObject({ method: "GET", credentials: "include" });
  });

  it("does not resume a stopped take even with an inconsistent active flag", async () => {
    const stopped = { ...take, status: "stopped", stoppedAt: "2026-08-01T12:05:00.000Z" };
    const { api } = setup({ active: true, sessionStartedAt: startedAt, take: stopped });
    expect(await api.getRecordingState(guest.sessionId)).toEqual({
      active: false, sessionStartedAt: null, take: stopped,
    });
  });

  it.each([
    { active: true, sessionStartedAt: startedAt, take: null },
    { active: true, sessionStartedAt: "bad date", take },
    { active: true, sessionStartedAt: "2026-08-01T13:00:00Z", take },
    { active: true, sessionStartedAt: startedAt, take: { ...take, sessionId: "other" } },
    { active: true, sessionStartedAt: startedAt, take: { ...take, startedAt: 7 } },
  ])("rejects malformed recording state %#", async (body) => {
    const { api } = setup(body);
    await expect(api.getRecordingState(guest.sessionId)).rejects.toBeInstanceOf(SessionApiError);
  });

  it("propagates network exceptions without retries or parsing a fake success", async () => {
    const { api, fetch } = setup();
    const error = new TypeError("offline");
    fetch.mockRejectedValueOnce(error);
    await expect(api.getGuest(guest.sessionId)).rejects.toBe(error);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reports HTTP errors without exposing body secrets", async () => {
    const { api, fetch } = setup();
    fetch.mockResolvedValueOnce(response({ error: "invite-secret" }, 503));
    await expect(api.getGuest(guest.sessionId)).rejects.toMatchObject({
      name: "SessionApiError", status: 503, message: "Guest API request failed (503)",
    });
  });

  it.each([
    response({}, 302),
    response(guest, 200, { redirected: true }),
    response(guest, 200, { url: "https://second.example/api/auth/me" }),
    response(guest, 200, { url: `${origin}/other-path` }),
  ])("rejects redirects or unexpected response URLs %#", async (result) => {
    const { api, fetch } = setup();
    fetch.mockResolvedValueOnce(result);
    await expect(api.getGuest(guest.sessionId)).rejects.toBeInstanceOf(SessionApiError);
    expect(fetch.mock.calls[0][1].redirect).toBe("error");
  });
});

describe("recording-scoped final upload requests", () => {
  it("gets part 9999 using only scoped token, not session cookies or a file PUT", async () => {
    const { api, fetch } = setup(target);
    expect(await api.presignFinal(identity)).toEqual(target);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${origin}/api/upload/presign`, {
      method: "POST", credentials: "omit", redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "X-Cozytrack-Recording-Token": identity.recordingToken,
      },
      body: JSON.stringify({
        sessionId: identity.sessionId, trackId: identity.trackId,
        segmentId: identity.segmentId, partNumber: 9999,
      }),
    });
  });

  it("preserves segment identity and inspects the returned track status", async () => {
    const track = {
      id: identity.trackId, sessionId: identity.sessionId, takeId: identity.takeId,
      participantId: identity.participantId, status: "failed",
    };
    const { api, fetch } = setup(track);
    expect(await api.completeRecording(identity, 123)).toEqual(track);
    expect(fetch.mock.calls[0][0]).toBe(`${origin}/api/upload/complete`);
    expect(fetch.mock.calls[0][1].credentials).toBe("omit");
    expect(JSON.parse(fetch.mock.calls[0][1].body!)).toEqual({
      sessionId: identity.sessionId, trackId: identity.trackId,
      segmentId: identity.segmentId, durationMs: 123,
    });
  });

  const completed = {
    id: identity.trackId, sessionId: identity.sessionId, takeId: identity.takeId,
    participantId: identity.participantId, status: "complete",
  };
  it.each([
    ["presign", target, (api: HttpSessionApi) => api.presignFinal(identity)],
    ["complete", completed, (api: HttpSessionApi) => api.completeRecording(identity, 100)],
  ] as const)("falls back to the guest's sign-in when the recording token has expired (%s)", async (path, body, send) => {
    const { api, fetch } = setup(body);
    fetch.mockResolvedValueOnce(response({ error: "unauthorized" }, 401));

    expect(await send(api)).toEqual(body);

    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, retry] = fetch.mock.calls[1];
    expect(url).toBe(`${origin}/api/upload/${path}`);
    expect(retry.credentials).toBe("include");
    expect(retry.headers).toEqual({ "Content-Type": "application/json" });
    expect(retry.body).toBe(fetch.mock.calls[0][1].body);
  });

  it("does not retry with the guest's sign-in for any other refusal", async () => {
    const { api, fetch } = setup(target);
    fetch.mockResolvedValueOnce(response({}, 409));
    await expect(api.presignFinal(identity)).rejects.toMatchObject({ status: 409 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("reports the refusal when the guest's sign-in has expired too", async () => {
    const { api, fetch } = setup(target);
    fetch.mockResolvedValue(response({}, 401));
    await expect(api.presignFinal(identity)).rejects.toMatchObject({ status: 401 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("refuses a retained recording from a different origin before sending its token", async () => {
    const { api, fetch } = setup({}, { origin: "https://second.example" });
    await expect(api.presignFinal(identity)).rejects.toThrow(/origin/);
    await expect(api.completeRecording(identity, 100)).rejects.toThrow(/origin/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("rejects a final target for a sibling segment", async () => {
    const { api } = setup({ ...target, segmentId: "sibling-segment" });
    await expect(api.presignFinal(identity)).rejects.toThrow(/identity mismatch/);
  });

  it.each(["id", "sessionId", "takeId", "participantId"])(
    "does not accept completion for the wrong %s", async (field) => {
      const { api } = setup({
        id: identity.trackId, sessionId: identity.sessionId, takeId: identity.takeId,
        participantId: identity.participantId, status: "complete", [field]: "different",
      });
      await expect(api.completeRecording(identity, 100)).rejects.toThrow(/identity mismatch/);
    },
  );
});

// Mirrors the allow-list in
// mobile/modules/cozytrack-recording/android/src/main/java/expo/modules/cozytrack/GuestHttp.kt
// (GuestHttp.request). The native adapter rejects any other header before the
// request leaves the device, so every API call would fail on a real phone.
const NATIVE_ALLOWED_REQUEST_HEADERS = ["content-type", "x-cozytrack-recording-token"];

describe("native Android HTTP adapter header contract", () => {
  it("sends only request headers the native adapter allows", async () => {
    const { api, fetch } = setup();
    await api.getGuest(guest.sessionId);

    fetch.mockResolvedValueOnce(response({ ok: true, sessionId: guest.sessionId }));
    await api.acceptInvite(`${origin}/join/invite-secret`, "Guest");

    fetch.mockResolvedValueOnce(response(target));
    await api.presignFinal(identity);

    const sent = fetch.mock.calls.flatMap(([, request]) =>
      Object.keys(request.headers).map((name) => name.toLowerCase()));
    // Covers GET without a body, cookie POST with a body, and recording-token POST.
    expect(sent).toContain("content-type");
    expect(sent).toContain("x-cozytrack-recording-token");
    expect(sent.filter((name) => !NATIVE_ALLOWED_REQUEST_HEADERS.includes(name))).toEqual([]);
  });
});
