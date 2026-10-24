import type {
  ControlMessage,
  ControlSender,
  ParticipantMetadata,
} from "./contracts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.includes("T") && Number.isFinite(Date.parse(value));
}

export function parseParticipantMetadata(metadata: string | undefined): ParticipantMetadata | null {
  if (!metadata) return null;
  try {
    const value: unknown = JSON.parse(metadata);
    if (!isRecord(value) || (value.role !== "host" && value.role !== "guest")) return null;
    return {
      role: value.role,
      ...(isNonEmptyString(value.participantId) ? { participantId: value.participantId } : {}),
      ...(isNonEmptyString(value.displayName) ? { displayName: value.displayName } : {}),
    };
  } catch {
    return null;
  }
}

/** Metadata must come from the room participant's signed token, not the payload. */
export function isHostSender(sender: ControlSender): boolean {
  const metadata = parseParticipantMetadata(sender.metadata);
  return isNonEmptyString(sender.identity) && metadata?.role === "host" &&
    (metadata.participantId === undefined || metadata.participantId === sender.identity);
}

/** Accept parsed JSON or a JSON string; decoding native data bytes is an adapter concern. */
export function parseControlMessage(raw: unknown): ControlMessage | null {
  let value = raw;
  if (typeof raw === "string") {
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }
  if (!isRecord(value)) return null;
  if (value.type === "recording_stop") return { type: "recording_stop" };
  if (value.takeId !== undefined && !isNonEmptyString(value.takeId)) return null;
  if (value.type === "recording_start") {
    if (!isTimestamp(value.sessionStartedAt)) return null;
    return {
      type: "recording_start",
      sessionStartedAt: value.sessionStartedAt,
      ...(value.takeId !== undefined ? { takeId: value.takeId as string } : {}),
    };
  }
  if (value.type !== "recording_status" ||
    !["connected", "recording", "finalizing", "failed"].includes(value.state as string)) return null;
  if (value.sessionStartedAt !== undefined && !isTimestamp(value.sessionStartedAt)) return null;
  if (value.reason !== undefined && typeof value.reason !== "string") return null;
  return {
    type: "recording_status",
    state: value.state as "connected" | "recording" | "finalizing" | "failed",
    ...(value.takeId !== undefined ? { takeId: value.takeId as string } : {}),
    ...(value.sessionStartedAt !== undefined
      ? { sessionStartedAt: value.sessionStartedAt as string } : {}),
    ...(value.reason !== undefined ? { reason: value.reason as string } : {}),
  };
}
