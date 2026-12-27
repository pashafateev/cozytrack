import { vi } from "vitest";
import type {
  BeginRecordingInput,
  GuestIdentity,
  LocalRecording,
  RecordingIdentity,
  RecordingState,
} from "../../mobile/src/core/contracts";
import { RecordingCoordinator } from "../../mobile/src/core/recording-coordinator";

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

export function harness(initial: LocalRecording[] = []) {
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
