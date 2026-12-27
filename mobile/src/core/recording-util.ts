import type { LocalRecording } from "./contracts";

export function copy(recording: LocalRecording): LocalRecording {
  return { ...recording, identity: { ...recording.identity } };
}

export function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error("Recording operation failed");
}

/** Offline, a lost response, or a busy server; not a refusal that would repeat. */
export function mayPass(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status !== "number" || status >= 500 || status === 408 || status === 429;
}

export function checkDuration(durationMs: number): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) throw new Error("Invalid local recording duration");
}
