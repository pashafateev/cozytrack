import type { RecordingSender } from "./recording-sender";

/** Platform-neutral guest protocol. Native adapters own cookies, files and audio. */
export type GuestIdentity = {
  role: "guest";
  sessionId: string;
  participantId: string;
  name: string;
};

export type OriginOptions = { allowInsecureDevelopment?: boolean };

export type HttpRequest = {
  method: "GET" | "POST" | "PATCH";
  headers: Record<string, string>;
  credentials: "include" | "omit";
  /** The adapter MUST reject redirects before forwarding any request. */
  redirect: "error";
  body?: string;
};

export type HttpResponse = {
  ok: boolean;
  status: number;
  url?: string;
  redirected?: boolean;
  json(): Promise<unknown>;
};

/** Cookie values never cross this boundary into application JavaScript. */
export type NativeFetch = (url: string, request: HttpRequest) => Promise<HttpResponse>;

export type RecordingTake = {
  id: string;
  sessionId: string;
  startedAt: string;
  stoppedAt: string | null;
  status: string;
};

export type RecordingState = {
  active: boolean;
  sessionStartedAt: string | null;
  take: RecordingTake | null;
};

export type ParticipantRecordingStatus =
  | "connected"
  | "recording"
  | "finalizing"
  | "complete"
  | "failed";

export type ParticipantStatus = {
  takeId: string;
  recordingStatus: ParticipantRecordingStatus;
  reason?: string;
};

export type BeginRecordingInput = {
  sessionId: string;
  takeId: string;
  sessionStartedAt: string;
  trackId: string;
  participantName: string;
};

export type UploadTarget = {
  url: string;
  key: string;
  trackId: string;
  segmentId: string;
};

export type InitialUploadTarget = UploadTarget & { recordingToken: string };

export type UploadedTrack = {
  id: string;
  sessionId: string;
  takeId: string | null;
  participantId: string | null;
  status: string;
};

export type RecordingIdentity = {
  origin: string;
  sessionId: string;
  takeId: string;
  sessionStartedAt: string;
  trackId: string;
  segmentId: string;
  participantId: string;
  participantName: string;
  recordingToken: string;
};

export type LocalRecording = {
  /** Private file identifier, NOT the logical track id (siblings share that id). */
  id: string;
  identity: RecordingIdentity;
  state: "recording" | "available" | "uploading" | "failed";
  durationMs?: number;
  error?: string;
  /** Persisted after a successful final PUT, before calling completion. */
  finalUploaded?: boolean;
  /** Capture was truncated/faulted; only explicit retry may transfer it. */
  interrupted?: boolean;
  /** The studio refused it, as `error` says; only explicit retry sends it again. */
  refused?: boolean;
};

export interface LocalRecordingStore {
  list(): Promise<LocalRecording[]>;
  create(recording: LocalRecording): Promise<void>;
  update(recording: LocalRecording): Promise<void>;
  /** Removes this manifest and its private media, never sibling segments. */
  remove(id: string): Promise<void>;
}

export type RecorderStopResult = {
  durationMs: number;
  interrupted?: boolean;
  error?: string;
};

export interface LocalRecorder {
  /** A rejected start must leave no live capture; any partial file is retained. */
  start(id: string): Promise<void>;
  /** Resolves once captured samples are durable. Must not wait for encoding. */
  stop(): Promise<RecorderStopResult>;
  /** Checks and measures a killed-process file by id, without encoding it. */
  recover(id: string): Promise<{ durationMs: number }>;
  /**
   * Builds the upload file from retained samples; returns at once if it exists.
   * May take minutes, so it must not delay another capture's start or stop.
   */
  encode(id: string): Promise<void>;
}

/**
 * Separate, cookie-free native PUT client. Resolve only after accepted media.
 * Use audio/webm and honor presigned If-None-Match: * (412 is an accepted retry).
 * Do not forward cookies or recording tokens, and do not follow redirects.
 */
export type UploadFile = (id: string, url: string) => Promise<void>;

/** No take mutation, host, or finalization APIs are exposed to the guest app. */
export interface SessionApi {
  readonly origin: string;
  acceptInvite(inviteUrl: string, name: string): Promise<GuestIdentity>;
  getGuest(sessionId: string): Promise<GuestIdentity>;
  getLiveKitToken(sessionId: string, participantName: string): Promise<string>;
  getRecordingState(sessionId: string): Promise<RecordingState>;
  reportStatus(sessionId: string, status: ParticipantStatus): Promise<void>;
  beginRecording(input: BeginRecordingInput): Promise<InitialUploadTarget>;
  presignFinal(identity: RecordingIdentity): Promise<UploadTarget>;
  completeRecording(identity: RecordingIdentity, durationMs: number): Promise<UploadedTrack>;
}

export type ParticipantMetadata = {
  role: "host" | "guest";
  participantId?: string;
  displayName?: string;
};

export type ControlSender = { identity: string; metadata?: string };

export type ControlMessage =
  | { type: "recording_start"; sessionStartedAt: string; takeId?: string }
  | { type: "recording_stop" }
  | {
      type: "recording_status";
      state: Exclude<ParticipantRecordingStatus, "complete">;
      takeId?: string;
      sessionStartedAt?: string;
      reason?: string;
    };

/** Native room audio ownership stays behind this boundary, not in the core. */
export interface ConversationTransport {
  connect(options: { url: string; token: string }): Promise<void>;
  disconnect(): Promise<void>;
  onControlMessage(handler: (message: unknown, sender: ControlSender) => void): () => void;
  sendControlMessage(message: ControlMessage): Promise<void>;
}

export type CoordinatorState = {
  phase: "idle" | "starting" | "recording" | "stopping";
  active: LocalRecording | null;
};

export type RecordingCoordinatorDeps = {
  sessionApi: SessionApi;
  guest: GuestIdentity;
  recorder: LocalRecorder;
  store: LocalRecordingStore;
  uploadFile: UploadFile;
  /**
   * Sends and recovers finished recordings. The app passes its one sender, which
   * outlives the visit. Without it the coordinator builds its own from store,
   * recorder, uploadFile, sessionApi and uploads; that one never sends unasked.
   */
  sender?: RecordingSender;
  /** For a coordinator's own sender: share across visits that share a store. */
  uploads?: Map<string, Promise<void>>;
  /** Must generate a fresh UUID for each capture attempt. */
  generateId(): string;
  onState?(state: CoordinatorState): void;
  onError?(error: Error): void;
};
