import type {
  LocalRecorder,
  LocalRecording,
  LocalRecordingStore,
  ParticipantRecordingStatus,
  SessionApi,
  UploadedTrack,
  UploadFile,
} from "./contracts";
import { asError, checkDuration, copy } from "./recording-util";

/** The part of the guest API that sending needs. No room, guest or microphone. */
export type SenderApi = Pick<SessionApi, "origin" | "presignFinal" | "completeRecording" | "reportStatus">;

export type RecordingSenderDeps = {
  store: LocalRecordingStore;
  recorder: Pick<LocalRecorder, "recover" | "encode">;
  uploadFile: UploadFile;
  /** The upload API of that server, or null unless it is the one now configured. */
  apiFor(origin: string): SenderApi | null;
  /** The capture in progress. Its recording is never recovered, sent or discarded here. */
  capturing?(): { id: string; takeId: string } | null;
  /** Attempts in flight, by recording id. Senders that share a store share this. */
  inFlight?: Map<string, Promise<void>>;
  onChange?(): void;
  onError?(error: Error): void;
};

const CUT_SHORT = "Recovered interrupted capture; retained audio may be incomplete";

function verified(track: UploadedTrack, recording: LocalRecording): boolean {
  const identity = recording.identity;
  return track.status === "complete" && track.id === identity.trackId &&
    track.sessionId === identity.sessionId && track.takeId === identity.takeId &&
    track.participantId === identity.participantId;
}

/**
 * Owns every recording on the phone except the one being captured: finishes
 * what a closed app left behind, and sends each one to its studio. The phone
 * keeps its copy until that studio confirms it has the recording.
 */
export class RecordingSender {
  private readonly deps: RecordingSenderDeps;
  private readonly attempts: Map<string, Promise<void>>;
  /** Scans, the start of an attempt, and discards change manifests one at a time. */
  private localOperations: Promise<void> = Promise.resolve();
  private readonly statuses = new Map<string, Promise<void>>();

  constructor(deps: RecordingSenderDeps) {
    this.deps = deps;
    this.attempts = deps.inFlight ?? new Map();
  }

  /** Recordings being sent right now, each with the attempt that settles it. */
  get inFlight(): ReadonlyMap<string, Promise<void>> {
    return this.attempts;
  }

  private changed(): void {
    try {
      this.deps.onChange?.();
    } catch {
      // Observers cannot change persistence, sending, or cleanup.
    }
  }

  private reportError(error: unknown): void {
    try {
      this.deps.onError?.(asError(error));
    } catch {
      // Error presentation must not prevent local recovery.
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.localOperations.then(operation);
    this.localOperations = result.then(() => undefined, () => undefined);
    return result;
  }

  private isLive(id: string): boolean {
    return this.deps.capturing?.()?.id === id;
  }

  /** Best effort and in order for each take. Never rejects. */
  reportStatus(recording: LocalRecording, recordingStatus: ParticipantRecordingStatus): Promise<void> {
    const identity = recording.identity;
    const key = `${identity.sessionId}/${identity.takeId}`;
    const previous = this.statuses.get(key) ?? Promise.resolve();
    const next = previous.then(async () => {
      // An older sibling's recovery must not mark the current capture complete/failed.
      const live = this.deps.capturing?.();
      if (live && live.id !== recording.id && live.takeId === identity.takeId) return;
      const api = this.deps.apiFor(identity.origin);
      if (!api) return;
      try {
        await api.reportStatus(identity.sessionId, { takeId: identity.takeId, recordingStatus });
      } catch (error) {
        // Expired cookies or lost connectivity must never prevent local finalization.
        this.reportError(error);
      }
    });
    this.statuses.set(key, next);
    void next.then(() => {
      if (this.statuses.get(key) === next) this.statuses.delete(key);
    });
    return next;
  }

  /**
   * Finishes what a closed app left behind, without sending anything: a
   * recording that was still being captured is measured and marked cut short,
   * and one that was being sent can be sent again. Rejects if a manifest
   * cannot be read or written.
   */
  recover(): Promise<LocalRecording[]> {
    return this.enqueue(() => this.scan());
  }

  private async scan(): Promise<LocalRecording[]> {
    const recordings = await this.deps.store.list();
    for (const recording of recordings) {
      if (this.isLive(recording.id) || this.attempts.has(recording.id)) continue;
      if (recording.state === "recording" || recording.durationMs === undefined) {
        try {
          const output = await this.deps.recorder.recover(recording.id);
          checkDuration(output.durationMs);
          await this.deps.store.update({
            ...recording,
            state: "available",
            durationMs: output.durationMs,
            ...(recording.state === "recording" ? { interrupted: true, error: CUT_SHORT } : {}),
          });
        } catch (error) {
          await this.deps.store.update({
            ...recording, state: "failed", error: asError(error).message,
            ...(recording.state === "recording" ? { interrupted: true } : {}),
          });
          this.reportError(error);
        }
      } else if (recording.state === "uploading") {
        await this.deps.store.update({
          ...recording,
          state: "available",
          error: recording.interrupted ? recording.error || CUT_SHORT : undefined,
        });
      }
    }
    return (await this.deps.store.list()).map(copy);
  }

  /**
   * Sends one finished recording; a second call while it is being sent joins
   * the same attempt. Asking for a recording that was cut short sends it too.
   * A failure is reported through onError and the recording is kept.
   */
  send(id: string): Promise<void> {
    const pending = this.attempts.get(id);
    if (pending) return pending;
    const attempt = this.upload(id).catch((error: unknown) => {
      this.reportError(error);
      throw asError(error);
    });
    this.attempts.set(id, attempt);
    const settled = () => {
      this.attempts.delete(id);
      this.changed();
    };
    void attempt.then(settled, settled);
    return attempt;
  }

  private async upload(id: string): Promise<void> {
    let recording: LocalRecording | undefined;
    try {
      let sending!: LocalRecording;
      const api = await this.enqueue(async () => {
        if (this.isLive(id)) throw new Error("Cannot upload an active recording");
        const retained = (await this.deps.store.list()).find((entry) => entry.id === id);
        if (!retained) throw new Error("Local recording not found");
        const server = this.deps.apiFor(retained.identity.origin);
        if (!server) throw new Error("Recording belongs to a different API origin");
        if (retained.state === "recording" || retained.durationMs === undefined) {
          throw new Error("Recover retained recording before uploading");
        }
        if (retained.interrupted && !retained.finalUploaded) {
          // This explicit action authorizes recovery/transfer of truncated
          // media. Automatic stop/catch-up paths never take it.
          const output = await this.deps.recorder.recover(retained.id);
          checkDuration(output.durationMs);
          retained.durationMs = output.durationMs;
        }
        checkDuration(retained.durationMs);
        sending = { ...copy(retained), state: "uploading" as const, error: undefined };
        await this.deps.store.update(copy(sending));
        this.changed();
        return server;
      });
      recording = sending;
      await this.reportStatus(recording, "finalizing");
      if (!recording.finalUploaded) {
        // Outside the local queue: this can take minutes, and the host may
        // start another take. The upload link expires, so ask for it after.
        await this.deps.recorder.encode(id);
        const target = await api.presignFinal(recording.identity);
        if (target.trackId !== recording.identity.trackId ||
          target.segmentId !== recording.identity.segmentId) throw new Error("Final upload identity mismatch");
        await this.deps.uploadFile(id, target.url);
        recording = { ...recording, finalUploaded: true };
        await this.deps.store.update(copy(recording));
      }
      const track = await api.completeRecording(recording.identity, recording.durationMs!);
      if (!verified(track, recording)) throw new Error("Remote recording completion is not verified");
      // Cleanup is per local attempt, never by logical track or take.
      await this.deps.store.remove(id);
      await this.reportStatus(recording, "complete");
    } catch (error) {
      if (recording) {
        try {
          await this.deps.store.update({ ...recording, state: "failed", error: asError(error).message });
        } catch (persistenceError) {
          this.reportError(persistenceError);
        }
        void this.reportStatus(recording, "failed");
      }
      throw error;
    }
  }

  /** The guest's own decision; never the live capture or a recording being sent. */
  discard(id: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.isLive(id)) throw new Error("Cannot discard an active recording");
      if (this.attempts.has(id)) throw new Error("Cannot discard a recording that is being sent");
      await this.deps.store.remove(id);
      this.changed();
    });
  }
}
