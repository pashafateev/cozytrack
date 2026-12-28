import { vi } from "vitest";
import type {
  BeginRecordingInput,
  GuestIdentity,
  LocalRecording,
  RecordingIdentity,
  RecordingState,
} from "../../mobile/src/core/contracts";
import { RecordingCoordinator } from "../../mobile/src/core/recording-coordinator";
import { RecordingSender } from "../../mobile/src/core/recording-sender";

export const origin = "https://studio.example";
export const guest: GuestIdentity = {
  role: "guest", sessionId: "session-1", participantId: "guest_1", name: "Guest",
};
export const startedAt = "2026-08-01T12:00:00.000Z";
export const liveState: RecordingState = {
  active: true, sessionStartedAt: startedAt,
  take: { id: "take-1", sessionId: guest.sessionId, startedAt, stoppedAt: null, status: "recording" },
};
export const stoppedState: RecordingState = { active: false, sessionStartedAt: null, take: null };
export const host = { identity: "host", metadata: '{"role":"host","participantId":"host"}' };
export const startControl = { type: "recording_start", takeId: "take-1", sessionStartedAt: startedAt };

export function uuid(value: number): string {
  return `00000000-0000-4000-8000-${String(value).padStart(12, "0")}`;
}

export function retained(value = 1, changes: Partial<LocalRecording> = {}): LocalRecording {
  return {
    id: uuid(value), state: "available", durationMs: 1000,
    identity: {
      origin, sessionId: guest.sessionId, takeId: "take-1", sessionStartedAt: startedAt,
      trackId: "logical-track", segmentId: uuid(value), participantId: guest.participantId,
      participantName: guest.name, recordingToken: `token-${value}`,
    },
    ...changes,
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function clone(recording: LocalRecording): LocalRecording {
  return { ...recording, identity: { ...recording.identity } };
}

/** The phone's store and files, and a studio's API, with no coordinator or room. */
function doubles(initial: LocalRecording[]) {
  const events: string[] = [];
  const recordings = new Map(initial.map((recording) => [recording.id, clone(recording)]));
  const store = {
    list: vi.fn(async () => [...recordings.values()].map(clone)),
    create: vi.fn(async (recording: LocalRecording) => {
      events.push("store:create");
      if (recordings.has(recording.id)) throw new Error("Duplicate private file id");
      recordings.set(recording.id, clone(recording));
    }),
    update: vi.fn(async (recording: LocalRecording) => {
      events.push(`store:${recording.state}${recording.finalUploaded ? ":uploaded" : ""}`);
      if (!recordings.has(recording.id)) throw new Error("Missing manifest");
      recordings.set(recording.id, clone(recording));
    }),
    remove: vi.fn(async (id: string) => {
      events.push("store:remove");
      recordings.delete(id);
    }),
  };
  const recorder = {
    start: vi.fn(async (_id: string) => { events.push("recorder:start"); }),
    stop: vi.fn(async (): Promise<{ durationMs: number; interrupted?: boolean; error?: string }> => {
      events.push("recorder:stop");
      return { durationMs: 1000 };
    }),
    recover: vi.fn(async (_id: string) => {
      events.push("recorder:recover");
      return { durationMs: 900 };
    }),
    encode: vi.fn(async (_id: string) => {}),
  };
  const sessionApi = {
    origin,
    acceptInvite: vi.fn(async (_url: string, _name: string) => guest),
    getGuest: vi.fn(async (_sessionId: string) => guest),
    getLiveKitToken: vi.fn(async (_sessionId: string, _name: string) => "room-token"),
    getRecordingState: vi.fn(async (_sessionId: string) => liveState),
    reportStatus: vi.fn(async (_sessionId: string, _status: unknown) => {}),
    beginRecording: vi.fn(async (input: BeginRecordingInput) => {
      events.push("api:begin");
      return {
        url: "https://storage.example/chunk0", key: "chunk0",
        trackId: "logical-track", segmentId: input.trackId, recordingToken: `token-${input.trackId}`,
      };
    }),
    presignFinal: vi.fn(async (identity: RecordingIdentity) => {
      events.push("api:presign-final");
      return {
        url: "https://storage.example/recording.webm", key: "recording.webm",
        trackId: identity.trackId, segmentId: identity.segmentId,
      };
    }),
    completeRecording: vi.fn(async (identity: RecordingIdentity, _durationMs: number) => {
      events.push("api:complete");
      return {
        id: identity.trackId, sessionId: identity.sessionId, takeId: identity.takeId,
        participantId: identity.participantId, status: "complete",
      };
    }),
  };
  const uploadFile = vi.fn(async (_id: string, _url: string) => { events.push("native:put"); });
  return { events, recordings, store, recorder, sessionApi, uploadFile };
}

export function harness(initial: LocalRecording[] = []) {
  const { events, recordings, store, recorder, sessionApi, uploadFile } = doubles(initial);
  let nextId = 100;
  const generateId = vi.fn(() => uuid(nextId++));
  const onState = vi.fn();
  const onError = vi.fn();
  const coordinator = new RecordingCoordinator({
    sessionApi, guest, recorder, store, uploadFile, generateId, onState, onError,
  });
  return {
    coordinator, sessionApi, recorder, store, uploadFile, generateId,
    recordings, events, onState, onError,
  };
}

export async function ready(initial: LocalRecording[] = []) {
  const result = harness(initial);
  await result.coordinator.recoverRetained();
  result.events.length = 0;
  return result;
}

export const otherOrigin = "https://other.example";

/**
 * A sender on its own: no coordinator, no room, no guest identity. `server.api`
 * is the studio the phone is configured for, and `live.capture` what a room
 * would be recording.
 */
export function sending(initial: LocalRecording[] = []) {
  const parts = doubles(initial);
  const server: { api: typeof parts.sessionApi | null } = { api: parts.sessionApi };
  const live: { capture: { id: string; takeId: string } | null } = { capture: null };
  const onChange = vi.fn();
  const onError = vi.fn();
  const sender = new RecordingSender({
    store: parts.store,
    recorder: parts.recorder,
    uploadFile: parts.uploadFile,
    apiFor: (requested) => server.api?.origin === requested ? server.api : null,
    capturing: () => live.capture,
    // Looked up when called, so a test's fake timers apply.
    timers: {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    },
    onChange,
    onError,
  });
  return { ...parts, sender, server, live, onChange, onError };
}

/** Lets every promise that is ready run, without moving a fake clock. */
export function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
