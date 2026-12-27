import type {
  BeginRecordingInput,
  GuestIdentity,
  HttpRequest,
  InitialUploadTarget,
  NativeFetch,
  OriginOptions,
  ParticipantStatus,
  RecordingIdentity,
  RecordingState,
  RecordingTake,
  SessionApi,
  UploadedTrack,
  UploadTarget,
} from "./contracts";
import { isNonEmptyString, isRecord, isTimestamp } from "./control";
import { parseInviteUrl } from "./invite";
import {
  assertRecordingOrigin,
  assertSecureUrl,
  normalizeOrigin,
  parseAbsoluteUrl,
} from "./origin";

export class SessionApiError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "SessionApiError";
  }
}

function requiredString(value: unknown, label: string): string {
  if (!isNonEmptyString(value)) throw new SessionApiError(`Invalid ${label}`);
  return value;
}

function object(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new SessionApiError("Invalid API response");
  return value;
}

function duration(value: number): void {
  if (!Number.isFinite(value) || value < 0) throw new SessionApiError("Invalid recording duration");
}

export class HttpSessionApi implements SessionApi {
  readonly origin: string;
  private readonly fetch: NativeFetch;
  private readonly options: OriginOptions;

  constructor(options: OriginOptions & { origin: string; fetch: NativeFetch }) {
    this.origin = normalizeOrigin(options.origin, options);
    this.fetch = options.fetch;
    this.options = { allowInsecureDevelopment: options.allowInsecureDevelopment };
  }

  private async request(
    path: string,
    method: HttpRequest["method"],
    body?: Record<string, unknown>,
    recordingToken?: string,
  ): Promise<Record<string, unknown>> {
    const url = `${this.origin}${path}`;
    const response = await this.fetch(url, {
      method,
      credentials: recordingToken ? "omit" : "include",
      redirect: "error",
      // Only headers the native Android adapter (GuestHttp.kt) allows; it rejects
      // anything else before the request leaves the device.
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(recordingToken ? { "X-Cozytrack-Recording-Token": recordingToken } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    // Defense in depth; the native adapter must not follow a redirect at all.
    if (response.redirected ||
      (response.url !== undefined && response.url !== url)) {
      throw new SessionApiError("API redirects are not allowed", response.status);
    }
    if (!response.ok || response.status < 200 || response.status >= 300) {
      // Do not echo response bodies, invite tokens or recording credentials into errors.
      throw new SessionApiError(`Guest API request failed (${response.status})`, response.status);
    }
    return object(await response.json());
  }

  /**
   * The recording token outlives a lost guest cookie, but not forever (12 hours).
   * A retained recording retried later is authorised by the guest's current
   * sign-in for the same session instead, which the server also accepts.
   */
  private async uploadRequest(
    path: string, body: Record<string, unknown>, recordingToken: string,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.request(path, "POST", body, recordingToken);
    } catch (error) {
      if (!(error instanceof SessionApiError) || error.status !== 401) throw error;
      return await this.request(path, "POST", body);
    }
  }

  async acceptInvite(inviteUrl: string, name: string): Promise<GuestIdentity> {
    const invite = parseInviteUrl(inviteUrl, this.origin, this.options);
    const displayName = requiredString(name, "guest name").trim().slice(0, 80);
    const response = await this.request("/api/auth/accept-invite", "POST", {
      token: invite.token,
      name: displayName,
    });
    if (response.ok !== true) throw new SessionApiError("Invite was not accepted");
    return this.getGuest(requiredString(response.sessionId, "invite session id"));
  }

  async getGuest(sessionId: string): Promise<GuestIdentity> {
    requiredString(sessionId, "session id");
    const response = await this.request(
      `/api/auth/me?sessionId=${encodeURIComponent(sessionId)}`, "GET",
    );
    if (response.role !== "guest") {
      throw new SessionApiError("This mobile client requires a guest session, not a host principal");
    }
    if (response.sessionId !== sessionId) throw new SessionApiError("Guest session mismatch");
    return {
      role: "guest",
      sessionId,
      participantId: requiredString(response.participantId, "guest participant id"),
      name: requiredString(response.name, "guest name"),
    };
  }

  async getLiveKitToken(sessionId: string, participantName: string): Promise<string> {
    const guest = await this.getGuest(sessionId);
    if (guest.name !== participantName) throw new SessionApiError("Guest name mismatch");
    const response = await this.request("/api/livekit-token", "POST", {
      roomName: sessionId,
      participantName: guest.name,
    });
    return requiredString(response.token, "LiveKit token");
  }

  async getRecordingState(sessionId: string): Promise<RecordingState> {
    await this.getGuest(sessionId);
    const response = await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/recording-state`, "GET",
    );
    if (typeof response.active !== "boolean") throw new SessionApiError("Invalid recording state");
    let take: RecordingTake | null = null;
    if (response.take !== null) {
      const raw = object(response.take);
      if (raw.sessionId !== sessionId || !isTimestamp(raw.startedAt) ||
        (raw.stoppedAt !== null && !isTimestamp(raw.stoppedAt))) {
        throw new SessionApiError("Invalid recording take identity");
      }
      take = {
        id: requiredString(raw.id, "take id"),
        sessionId,
        startedAt: raw.startedAt,
        stoppedAt: raw.stoppedAt as string | null,
        status: requiredString(raw.status, "take status"),
      };
    }
    const active = response.active && take?.status === "recording" && take.stoppedAt === null;
    if (response.active && !take) throw new SessionApiError("Active state requires a take");
    if (active && (!isTimestamp(response.sessionStartedAt) ||
      Date.parse(response.sessionStartedAt) !== Date.parse(take!.startedAt))) {
      throw new SessionApiError("Active take start timestamp mismatch");
    }
    // A stopped/terminal take is never resumable, even if a stale flag says active.
    return { active: Boolean(active), sessionStartedAt: active ? take!.startedAt : null, take };
  }

  async reportStatus(sessionId: string, status: ParticipantStatus): Promise<void> {
    await this.getGuest(sessionId);
    requiredString(status.takeId, "take id");
    if (!["connected", "recording", "finalizing", "complete", "failed"]
      .includes(status.recordingStatus)) throw new SessionApiError("Invalid participant status");
    await this.request(
      `/api/sessions/${encodeURIComponent(sessionId)}/recording-state`, "PATCH",
      {
        takeId: status.takeId,
        recordingStatus: status.recordingStatus,
        ...(status.reason !== undefined ? { reason: status.reason.slice(0, 240) } : {}),
      },
    );
  }

  private target(response: Record<string, unknown>): UploadTarget {
    const url = requiredString(response.url, "upload URL");
    const parsed = parseAbsoluteUrl(url);
    assertSecureUrl(parsed, this.options);
    if (parsed.hash) throw new SessionApiError("Upload URLs must not contain fragments");
    return {
      url,
      key: requiredString(response.key, "upload key"),
      trackId: requiredString(response.trackId, "logical track id"),
      segmentId: requiredString(response.segmentId, "segment id"),
    };
  }

  async beginRecording(input: BeginRecordingInput): Promise<InitialUploadTarget> {
    const guest = await this.getGuest(input.sessionId);
    if (input.participantName !== guest.name) throw new SessionApiError("Guest name mismatch");
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      .test(input.trackId)) throw new SessionApiError("A new recording requires a UUID");
    requiredString(input.takeId, "take id");
    if (!isTimestamp(input.sessionStartedAt)) throw new SessionApiError("Invalid take timestamp");
    const response = await this.request("/api/upload/presign", "POST", {
      sessionId: input.sessionId,
      trackId: input.trackId,
      partNumber: 0,
      participantName: guest.name,
      sessionStartedAt: input.sessionStartedAt,
      takeId: input.takeId,
    });
    const target = this.target(response);
    // The server may reuse a logical track, but a new attempt must own its segment.
    if (target.segmentId !== input.trackId) throw new SessionApiError("New segment identity mismatch");
    return { ...target, recordingToken: requiredString(response.recordingToken, "recording token") };
  }

  private checkIdentity(identity: RecordingIdentity): void {
    assertRecordingOrigin(identity.origin, this.origin);
    for (const field of ["sessionId", "takeId", "trackId", "segmentId", "participantId",
      "participantName", "recordingToken"] as const) requiredString(identity[field], field);
    if (!isTimestamp(identity.sessionStartedAt)) throw new SessionApiError("Invalid take timestamp");
  }

  async presignFinal(identity: RecordingIdentity): Promise<UploadTarget> {
    this.checkIdentity(identity);
    const response = await this.uploadRequest("/api/upload/presign", {
      sessionId: identity.sessionId,
      trackId: identity.trackId,
      segmentId: identity.segmentId,
      partNumber: 9999,
    }, identity.recordingToken);
    const target = this.target(response);
    if (target.trackId !== identity.trackId || target.segmentId !== identity.segmentId) {
      throw new SessionApiError("Final upload identity mismatch");
    }
    return target;
  }

  async completeRecording(identity: RecordingIdentity, durationMs: number): Promise<UploadedTrack> {
    this.checkIdentity(identity);
    duration(durationMs);
    const response = await this.uploadRequest("/api/upload/complete", {
      sessionId: identity.sessionId,
      trackId: identity.trackId,
      segmentId: identity.segmentId,
      durationMs,
    }, identity.recordingToken);
    if (response.id !== identity.trackId || response.sessionId !== identity.sessionId ||
      response.takeId !== identity.takeId || response.participantId !== identity.participantId) {
      throw new SessionApiError("Completed track identity mismatch");
    }
    return {
      id: identity.trackId,
      sessionId: identity.sessionId,
      takeId: identity.takeId,
      participantId: identity.participantId,
      status: requiredString(response.status, "track status"),
    };
  }
}
