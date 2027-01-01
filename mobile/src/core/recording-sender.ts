import type {
  LocalRecorder,
  LocalRecording,
  LocalRecordingStore,
  ParticipantRecordingStatus,
  SessionApi,
  UploadedTrack,
  UploadFile,
} from "./contracts";
import { asError, checkDuration, copy, mayPass } from "./recording-util";

/** The part of the guest API that sending needs. No room, guest or microphone. */
export type SenderApi = Pick<SessionApi, "origin" | "presignFinal" | "completeRecording" | "reportStatus">;

export type SenderTimers = {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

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
  timers?: SenderTimers;
  onChange?(): void;
  onError?(error: Error): void;
};

/** What the guest is shown for one recording, and what they may do with it. */
export type SendOutlook = {
  sending: boolean;
  canSend: boolean;
  canDiscard: boolean;
  /** What happens next, or what the guest has to do. */
  note?: string;
};

/** Wait before the next automatic attempt; the last one repeats. */
export const RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 45_000, 120_000, 300_000];
/** Attempts on one recording between wakes. A wake or the guest's own retry starts the count again. */
export const MAX_AUTOMATIC_ATTEMPTS = 12;

const CUT_SHORT = "Recovered interrupted capture; retained audio may be incomplete";

const systemTimers: SenderTimers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Who started an attempt: the guest (or a capture that just ended), or the sender itself. */
type Asked = "asked" | "automatic";
type Stage = "start" | "link" | "upload" | "confirm";
/** What a failure means for the next attempt. */
type Failure = "retry" | "sign-in" | "refused";

function verified(track: UploadedTrack, recording: LocalRecording): boolean {
  const identity = recording.identity;
  return track.status === "complete" && track.id === identity.trackId &&
    track.sessionId === identity.sessionId && track.takeId === identity.takeId &&
    track.participantId === identity.participantId;
}

function finished(recording: LocalRecording): boolean {
  return recording.state !== "recording" && recording.durationMs !== undefined;
}

function classify(error: unknown): Failure {
  if (mayPass(error)) return "retry";
  return (error as { status?: unknown }).status === 401 ? "sign-in" : "refused";
}

/** In the guest's words. A failure that may pass keeps its own message. */
function explain(error: unknown, stage: Stage): Error {
  const status = (error as { status?: unknown } | null)?.status;
  const kind = classify(error);
  if (kind === "retry") return asError(error);
  const kept = "is kept on this phone and is not sent again automatically";
  const message = kind === "sign-in"
    ? "Your sign-in for this session has expired. Join the session again with a fresh invite, " +
      "and this recording will then be sent."
    : status === 409 && stage === "link"
      ? "The studio says this recording is already complete or closed, so it may already have the audio. " +
        `Ask the host to check. Your copy ${kept}; Retry may still work.`
      : `The studio did not accept this recording (HTTP ${String(status)}). It ${kept}. Retry may still work.`;
  return Object.assign(new Error(message), { status, cause: error });
}

/**
 * Owns every recording on the phone except the one being captured: finishes
 * what a closed app left behind, and sends each one to its studio, again and
 * again if need be. It needs no room, guest identity or microphone. The phone
 * keeps its copy until that studio confirms it has the recording.
 */
export class RecordingSender {
  private readonly deps: RecordingSenderDeps;
  private readonly timers: SenderTimers;
  private readonly attempts: Map<string, Promise<void>>;
  /** Scans, the start of an attempt, and discards change manifests one at a time. */
  private localOperations: Promise<void> = Promise.resolve();
  private readonly statuses = new Map<string, Promise<void>>();
  private running = false;
  /** Failed attempts on a recording since the last wake or the guest's retry. Not kept across app runs. */
  private readonly failures = new Map<string, number>();
  private readonly retries = new Map<string, unknown>();
  private readonly awaitingSignIn = new Set<string>();
  /** Recordings whose unreadable audio the guest has already been told about. */
  private readonly unreadable = new Set<string>();

  constructor(deps: RecordingSenderDeps) {
    this.deps = deps;
    this.timers = deps.timers ?? systemTimers;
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

  /** Whether the sender sends this recording without being asked. */
  private sendsUnasked(recording: LocalRecording): boolean {
    return finished(recording) && !this.isLive(recording.id) &&
      // Cut short: possibly incomplete, so only the guest decides to send it.
      !recording.interrupted && !recording.refused && !this.awaitingSignIn.has(recording.id) &&
      this.deps.apiFor(recording.identity.origin) !== null;
  }

  /** Begin sending by itself, now and after every wake(). Call once the server is configured. */
  start(): Promise<void> {
    this.running = true;
    return this.wake();
  }

  /** No more automatic attempts. An attempt in flight finishes; send() still works. */
  stop(): void {
    this.running = false;
    for (const id of [...this.retries.keys()]) this.cancelRetry(id);
    this.failures.clear();
  }

  /**
   * Something changed that may let recordings through: the app is back in
   * front, the connection returned, or the guest signed in. Recovers what a
   * closed app left behind and tries every recording it may send, at once and
   * from the shortest delay. Never rejects.
   */
  async wake(options: { signedIn?: boolean } = {}): Promise<void> {
    if (!this.running) return;
    if (options.signedIn) this.awaitingSignIn.clear();
    for (const id of [...this.retries.keys()]) this.cancelRetry(id);
    this.failures.clear();
    let recordings: LocalRecording[];
    try {
      recordings = await this.enqueue(() => this.scan(true));
    } catch (error) {
      this.reportError(error);
      try {
        // One manifest that cannot be rewritten must not hold back the others.
        recordings = await this.deps.store.list();
      } catch {
        return;
      }
    }
    if (!this.running) return;
    for (const recording of recordings) {
      if (this.sendsUnasked(recording) && !this.attempts.has(recording.id)) {
        void this.attempt(recording.id, "automatic").catch(() => { /* Kept; reported or retried. */ });
      }
    }
    this.changed();
  }

  /** Best effort and in order for each take. Never rejects. */
  reportStatus(recording: LocalRecording, recordingStatus: ParticipantRecordingStatus): Promise<void> {
    return this.status(recording, recordingStatus, false);
  }

  private status(
    recording: LocalRecording, recordingStatus: ParticipantRecordingStatus, quiet: boolean,
  ): Promise<void> {
    const identity = recording.identity;
    const key = `${identity.sessionId}/${identity.takeId}`;
    const previous = this.statuses.get(key) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        // An older sibling's recovery must not mark the current capture complete/failed.
        const live = this.deps.capturing?.();
        if (live && live.id !== recording.id && live.takeId === identity.takeId) return;
        await this.deps.apiFor(identity.origin)
          ?.reportStatus(identity.sessionId, { takeId: identity.takeId, recordingStatus });
      } catch (error) {
        // Expired cookies or lost connectivity must never prevent local finalization.
        if (!quiet) this.reportError(error);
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
   * recording that was never measured is measured and marked cut short, and
   * one that was being sent can be sent again. Rejects if a manifest cannot be
   * read or written.
   */
  recover(): Promise<LocalRecording[]> {
    return this.enqueue(() => this.scan(false));
  }

  private async scan(reportOnce: boolean): Promise<LocalRecording[]> {
    const recordings = await this.deps.store.list();
    for (const recording of recordings) {
      if (this.isLive(recording.id) || this.attempts.has(recording.id)) continue;
      if (!finished(recording)) {
        try {
          const output = await this.deps.recorder.recover(recording.id);
          checkDuration(output.durationMs);
          // Nothing stopped this capture in the normal way, so it may be incomplete.
          await this.deps.store.update({
            ...recording, state: "available", durationMs: output.durationMs, interrupted: true, error: CUT_SHORT,
          });
          this.unreadable.delete(recording.id);
        } catch (error) {
          await this.deps.store.update({
            ...recording, state: "failed", error: asError(error).message,
            ...(recording.state === "recording" ? { interrupted: true } : {}),
          });
          if (!reportOnce || !this.unreadable.has(recording.id)) this.reportError(error);
          this.unreadable.add(recording.id);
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
   * Sends one finished recording because the guest asked, or its capture just
   * ended; a call while it is being sent joins that attempt. Asking is the only
   * way a recording that was cut short is sent. A failure is reported through
   * onError and the recording is kept.
   */
  send(id: string): Promise<void> {
    const pending = this.attempts.get(id);
    if (pending) return pending;
    this.forget(id);
    return this.attempt(id, "asked");
  }

  /** The guest's own decision; never the live capture or a recording being sent. */
  discard(id: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.isLive(id)) throw new Error("Cannot discard an active recording");
      if (this.attempts.has(id)) throw new Error("Cannot discard a recording that is being sent");
      await this.deps.store.remove(id);
      this.forget(id);
      this.unreadable.delete(id);
      this.changed();
    });
  }

  describe(recording: LocalRecording): SendOutlook {
    const sending = this.attempts.has(recording.id);
    const live = this.isLive(recording.id);
    const reachable = this.deps.apiFor(recording.identity.origin) !== null;
    const idle = !sending && !live;
    let note: string | undefined;
    if (sending) {
      note = "Sending to the studio. Keep the app open until this disappears.";
    } else if (live) {
      note = undefined;
    } else if (!finished(recording)) {
      if (recording.state === "failed") note = "No audio could be read back for this recording, so it cannot be sent.";
    } else if (!reachable) {
      note = `This recording belongs to ${recording.identity.origin}. Join a session on that server again ` +
        (recording.interrupted ? "to send it with Retry." : "and it will be sent.");
    } else if (recording.interrupted) {
      note = "This recording was cut short and may be incomplete. It is only sent when you press Retry.";
    } else if (this.retries.has(recording.id)) {
      note = "Will try again automatically.";
    } else if ((this.failures.get(recording.id) ?? 0) >= MAX_AUTOMATIC_ATTEMPTS) {
      note = "Automatic attempts have stopped for now. They start again when the app is reopened " +
        "or the connection returns, or press Retry.";
    }
    return {
      sending,
      canSend: idle && reachable && finished(recording),
      canDiscard: idle,
      ...(note ? { note } : {}),
    };
  }

  private cancelRetry(id: string): void {
    if (this.retries.has(id)) this.timers.clearTimeout(this.retries.get(id));
    this.retries.delete(id);
  }

  private forget(id: string): void {
    this.cancelRetry(id);
    this.failures.delete(id);
    this.awaitingSignIn.delete(id);
  }

  /** One attempt per recording at a time; whoever else wants it sent joins this one. */
  private attempt(id: string, asked: Asked): Promise<void> {
    this.cancelRetry(id);
    const attempt = this.upload(id, asked);
    this.attempts.set(id, attempt);
    const settled = () => {
      this.attempts.delete(id);
      this.retryLater(id);
      this.changed();
    };
    void attempt.then(settled, settled);
    return attempt;
  }

  private retryLater(id: string): void {
    const failures = this.failures.get(id) ?? 0;
    if (!this.running || failures === 0 || failures >= MAX_AUTOMATIC_ATTEMPTS) return;
    const delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length) - 1];
    this.retries.set(id, this.timers.setTimeout(() => {
      this.retries.delete(id);
      if (!this.running || this.attempts.has(id)) return;
      void this.attempt(id, "automatic").catch(() => { /* Kept; retried or left for a wake. */ });
    }, delay));
  }

  private async upload(id: string, asked: Asked): Promise<void> {
    const quiet = asked === "automatic";
    let recording: LocalRecording | undefined;
    let stage: Stage = "start";
    try {
      let sending: LocalRecording | undefined;
      const api = await this.enqueue(async () => {
        if (!quiet && this.isLive(id)) throw new Error("Cannot upload an active recording");
        const retained = (await this.deps.store.list()).find((entry) => entry.id === id);
        // Discarded, refused, being captured or moved to another server since this was planned.
        if (quiet && (!retained || !this.sendsUnasked(retained))) return null;
        if (!retained) throw new Error("Local recording not found");
        const server = this.deps.apiFor(retained.identity.origin);
        if (!server) {
          throw new Error(`Recording belongs to a different API origin (${retained.identity.origin}). ` +
            "Join a session on that server again and it will be sent.");
        }
        if (!finished(retained)) throw new Error("Recover retained recording before uploading");
        if (retained.interrupted && !retained.finalUploaded) {
          // This explicit action authorizes recovery/transfer of truncated
          // media. Automatic attempts never take it.
          const output = await this.deps.recorder.recover(retained.id);
          checkDuration(output.durationMs);
          retained.durationMs = output.durationMs;
        }
        checkDuration(retained.durationMs!);
        sending = { ...copy(retained), state: "uploading", error: undefined };
        // A new attempt: whether the studio still refuses it is not known.
        delete sending.refused;
        await this.deps.store.update(copy(sending));
        this.changed();
        return server;
      });
      if (!api || !sending) {
        this.failures.delete(id);
        return;
      }
      recording = sending;
      await this.status(recording, "finalizing", quiet);
      if (!recording.finalUploaded) {
        // Outside the local queue: this can take minutes, and the host may
        // start another take. The upload link expires, so ask for it after.
        await this.deps.recorder.encode(id);
        stage = "link";
        const target = await api.presignFinal(recording.identity);
        if (target.trackId !== recording.identity.trackId ||
          target.segmentId !== recording.identity.segmentId) throw new Error("Final upload identity mismatch");
        stage = "upload";
        await this.deps.uploadFile(id, target.url);
        recording = { ...recording, finalUploaded: true };
        await this.deps.store.update(copy(recording));
      }
      stage = "confirm";
      const track = await api.completeRecording(recording.identity, recording.durationMs!);
      if (!verified(track, recording)) throw new Error("Remote recording completion is not verified");
      // Cleanup is per local attempt, never by logical track or take.
      await this.deps.store.remove(id);
      this.forget(id);
      await this.status(recording, "complete", quiet);
    } catch (error) {
      throw await this.failed(id, recording, error, stage, asked);
    }
  }

  /** Keeps the recording, says why, and decides whether the sender tries again by itself. */
  private async failed(
    id: string, recording: LocalRecording | undefined, error: unknown, stage: Stage, asked: Asked,
  ): Promise<Error> {
    const kind = classify(error);
    const told = explain(error, stage);
    if (recording && stage === "confirm" && (error as { status?: unknown } | null)?.status === 409) {
      // The studio has no usable copy, whatever the upload said. Send the file again next time.
      recording = { ...recording, finalUploaded: undefined };
    }
    if (recording) {
      try {
        await this.deps.store.update({
          ...recording, state: "failed", error: told.message, ...(kind === "refused" ? { refused: true } : {}),
        });
      } catch (persistenceError) {
        this.reportError(persistenceError);
      }
      // With no valid sign-in the status report would only fail as well.
      if (kind !== "sign-in") void this.status(recording, "failed", asked === "automatic");
    }
    // A refusal before anything was written (not found, another server) is the guest's to read, not to retry.
    const retries = kind === "retry" && (recording ? !recording.interrupted : asked === "automatic");
    const failures = retries ? (this.failures.get(id) ?? 0) + 1 : 0;
    this.forget(id);
    if (retries) this.failures.set(id, failures);
    if (kind === "sign-in") this.awaitingSignIn.add(id);
    // Tell the guest once; a later automatic attempt that fails the same way adds nothing.
    if (asked === "asked" || kind !== "retry" || failures === 1) this.reportError(told);
    return told;
  }
}
