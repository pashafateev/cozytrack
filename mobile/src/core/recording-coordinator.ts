import type {
  ControlMessage,
  ControlSender,
  CoordinatorState,
  LocalRecording,
  ParticipantRecordingStatus,
  RecordingCoordinatorDeps,
  RecordingState,
  RecordingTake,
} from "./contracts";
import { isHostSender, isNonEmptyString, isTimestamp, parseControlMessage } from "./control";
import { RecordingSender } from "./recording-sender";
import { asError, checkDuration, copy, mayPass } from "./recording-util";

function activeTake(state: RecordingState, sessionId: string): RecordingTake | null {
  const take = state.take;
  if (!state.active || !take || take.status !== "recording" || take.stoppedAt !== null) return null;
  if (take.sessionId !== sessionId || !isNonEmptyString(take.id) ||
    !isTimestamp(take.startedAt) || !isTimestamp(state.sessionStartedAt) ||
    Date.parse(take.startedAt) !== Date.parse(state.sessionStartedAt)) {
    throw new Error("Authoritative take identity mismatch");
  }
  return take;
}

/**
 * One native capture with serialized local transitions. Everything after a
 * capture is finished (recovery, sending, discarding) belongs to the sender.
 * Call recoverRetained() at startup, then reconcile() on join/reconnect/resume.
 */
export class RecordingCoordinator {
  private readonly deps: RecordingCoordinatorDeps;
  private readonly sender: RecordingSender;
  private localOperations: Promise<void> = Promise.resolve();
  private readonly closedTakes = new Set<string>();
  private recovered = false;
  private stopRevision = 0;
  private startPending = false;
  /** Admission whose outcome is unknown. Repeating its id cannot add a segment. */
  private admission: { takeId: string; id: string } | null = null;
  /** A capture whose manifest may exist although the recorder has not started. */
  private starting: { id: string; takeId: string } | null = null;
  private nextSnapshot = 0;
  private latestSnapshot: { sequence: number; take: RecordingTake | null } | null = null;
  private phase: CoordinatorState["phase"] = "idle";
  private active: LocalRecording | null = null;

  constructor(deps: RecordingCoordinatorDeps) {
    if (deps.guest.role !== "guest" || !isNonEmptyString(deps.guest.sessionId) ||
      !isNonEmptyString(deps.guest.participantId) || !isNonEmptyString(deps.guest.name)) {
      throw new Error("A verified guest identity is required");
    }
    this.deps = { ...deps, guest: { ...deps.guest } };
    // Without the app's sender, one of its own: it sends only when asked to.
    this.sender = deps.sender ?? new RecordingSender({
      store: deps.store,
      recorder: deps.recorder,
      uploadFile: deps.uploadFile,
      apiFor: (origin) => origin === deps.sessionApi.origin ? deps.sessionApi : null,
      capturing: () => this.liveCapture(),
      inFlight: deps.uploads,
      onChange: () => this.emit(),
      onError: (error) => this.reportError(error),
    });
  }

  getState(): CoordinatorState {
    return { phase: this.phase, active: this.active ? copy(this.active) : null };
  }

  /**
   * True until the native recorder is known to have stopped. False while only
   * the stopped recording's details remain unsaved: its audio is on the phone.
   */
  mayHoldMicrophone(): boolean {
    return this.active !== null && this.active.durationMs === undefined;
  }

  /**
   * The recording this visit is capturing, from before its details are on the
   * phone until capture has ended. The sender leaves it alone.
   */
  liveCapture(): { id: string; takeId: string } | null {
    return this.active ? { id: this.active.id, takeId: this.active.identity.takeId } : this.starting;
  }

  private emit(): void {
    try {
      this.deps.onState?.(this.getState());
    } catch {
      // Observers cannot change capture, persistence, or cleanup semantics.
    }
  }

  private reportError(error: unknown): void {
    try {
      this.deps.onError?.(asError(error));
    } catch {
      // Error presentation must not prevent local recovery.
    }
  }

  private observe<T>(operation: Promise<T>): Promise<T> {
    return operation.catch((error: unknown) => {
      this.reportError(error);
      throw asError(error);
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.localOperations.then(operation);
    this.localOperations = result.then(() => undefined, () => undefined);
    return result;
  }

  private requireRecovery(): void {
    if (!this.recovered) throw new Error("Call recoverRetained before recording or discarding");
  }

  private refuse(message: string): Promise<never> {
    return this.observe(Promise.reject(new Error(message)));
  }

  /** In order for each take, with the statuses the sender reports for it. */
  private status(recording: LocalRecording, recordingStatus: ParticipantRecordingStatus): Promise<void> {
    return this.sender.reportStatus(recording, recordingStatus);
  }

  /** Scan/finalize retained media, without starting capture or uploading anything. */
  recoverRetained(): Promise<LocalRecording[]> {
    return this.observe(this.enqueue(async () => {
      const recordings = await this.sender.recover();
      this.recovered = true;
      this.emit();
      return recordings;
    }));
  }

  /** Always asks the server; an existing live capture is not a reconnect segment. */
  reconcile(): Promise<void> {
    return this.reconcileHint();
  }

  /**
   * Like reconcile(), but resolves once local capture matches the server. An
   * earlier take's upload continues, so the next check is not held up by it.
   */
  async catchUp(): Promise<void> {
    const stopped = await this.followServer();
    if (stopped && !stopped.interrupted) this.uploadInBackground(stopped.id);
  }

  /**
   * True after the network, not the microphone or a refusal, prevented a start.
   * The host sends its start once, so the caller should catchUp() until cleared.
   */
  needsStartRetry(): boolean {
    return this.startPending;
  }

  private uploadInBackground(id: string): void {
    void this.retryUpload(id).catch(() => { /* Already reported; the recording is retained. */ });
  }

  private async reconcileHint(
    hint?: Extract<ControlMessage, { type: "recording_start" }>,
  ): Promise<void> {
    const stopped = await this.followServer(hint);
    if (stopped && !stopped.interrupted) await this.retryUpload(stopped.id);
  }

  private followServer(
    hint?: Extract<ControlMessage, { type: "recording_start" }>,
  ): Promise<LocalRecording | null> {
    const revision = this.stopRevision;
    const sequence = ++this.nextSnapshot;
    const local = (async () => {
      this.requireRecovery();
      // Reads must not own the local transition queue: a lost HTTP response
      // must never prevent a host stop or native interruption from closing audio.
      let state: RecordingState;
      try {
        state = await this.deps.sessionApi.getRecordingState(this.deps.guest.sessionId);
      } catch (error) {
        if (revision === this.stopRevision && !this.active) this.startPending = mayPass(error);
        throw error;
      }
      if (revision !== this.stopRevision ||
        sequence < (this.latestSnapshot?.sequence ?? 0)) return null;
      const take = activeTake(state, this.deps.guest.sessionId);
      this.latestSnapshot = { sequence, take };
      this.startPending = false;
      return this.enqueue(async () => {
        // Guard the entire snapshot, including its stop decision. An older
        // inactive response must not stop a capture begun by a newer read.
        if (revision !== this.stopRevision ||
          sequence !== this.latestSnapshot?.sequence) return null;
        let stopped: LocalRecording | null = null;
        if (this.active && this.active.identity.takeId !== take?.id) {
          this.closedTakes.add(this.active.identity.takeId);
          stopped = await this.finishCapture();
        }
        // Start controls are hints, not authority. Never attach a stale hint to a newer take.
        const matchesHint = !hint || (Date.parse(hint.sessionStartedAt) === Date.parse(take?.startedAt ?? "") &&
          (hint.takeId === undefined || hint.takeId === take?.id));
        if (!this.active && take && matchesHint && this.canCapture(take, revision)) {
          try {
            await this.startCapture(take, revision);
          } catch (error) {
            // The caller gets the error, not the take that ended: send it from here.
            if (stopped && !stopped.interrupted) this.uploadInBackground(stopped.id);
            throw error;
          }
        }
        return stopped;
      });
    })();
    return this.observe(local);
  }

  private canCapture(take: RecordingTake, revision: number): boolean {
    const latest = this.latestSnapshot?.take;
    return revision === this.stopRevision && !this.closedTakes.has(take.id) &&
      latest?.id === take.id && Date.parse(latest.startedAt) === Date.parse(take.startedAt);
  }

  /** Sender metadata must be supplied by the authenticated room adapter. */
  handleControl(raw: unknown, sender: ControlSender): Promise<void> {
    const message = parseControlMessage(raw);
    if (!message || !isHostSender(sender)) return Promise.resolve();
    if (message.type === "recording_start") return this.reconcileHint(message);
    if (message.type === "recording_stop") return this.stopLocal(true);
    return Promise.resolve();
  }

  private async startCapture(take: RecordingTake, revision: number): Promise<void> {
    this.phase = "starting";
    this.emit();
    let recording: LocalRecording | null = null;
    try {
      const id = this.admission?.takeId === take.id ? this.admission.id : this.deps.generateId();
      if (!isNonEmptyString(id)) throw new Error("A new recording id is required");
      this.admission = null;
      const target = await this.deps.sessionApi.beginRecording({
        sessionId: this.deps.guest.sessionId,
        takeId: take.id,
        sessionStartedAt: take.startedAt,
        trackId: id,
        participantName: this.deps.guest.name,
      }).catch((error: unknown) => {
        if (mayPass(error) && this.canCapture(take, revision)) {
          this.startPending = true;
          this.admission = { takeId: take.id, id };
        }
        throw error;
      });
      if (target.segmentId !== id || !isNonEmptyString(target.trackId) ||
        !isNonEmptyString(target.recordingToken)) throw new Error("Initial recording identity mismatch");
      recording = {
        id,
        state: "recording",
        identity: {
          origin: this.deps.sessionApi.origin,
          sessionId: this.deps.guest.sessionId,
          takeId: take.id,
          sessionStartedAt: take.startedAt,
          trackId: target.trackId,
          segmentId: target.segmentId,
          participantId: this.deps.guest.participantId,
          participantName: this.deps.guest.name,
          recordingToken: target.recordingToken,
        },
      };
      // The server may return an existing logical track. The private file id
      // and new segment id must still belong to this attempt alone. Admission
      // has already created a server segment, so persist its identity/token
      // even when a stop or newer snapshot cancelled capture during the request.
      this.starting = { id, takeId: take.id };
      await this.deps.store.create(copy(recording));
      if (!this.canCapture(take, revision)) {
        recording = {
          ...recording,
          state: "failed",
          interrupted: true,
          error: "Capture cancelled before start; server segment identity retained, no audio captured",
        };
        await this.deps.store.update(copy(recording));
        void this.status(recording, "failed");
        return;
      }
      this.active = recording;
      this.emit();
      await this.deps.recorder.start(id);
      this.phase = "recording";
      this.emit();
      void this.status(recording, "recording");
    } catch (error) {
      if (recording && this.active?.id === recording.id) {
        this.active = null;
        await this.deps.store.update({ ...recording, state: "failed", error: asError(error).message });
        void this.status(recording, "failed");
      }
      throw error;
    } finally {
      this.starting = null;
      if (!this.active) {
        this.phase = "idle";
        this.emit();
      }
    }
  }

  /**
   * End this device's capture even offline (e.g. native interruption or leave).
   * A later reconcile may resume the same still-active take as a NEW segment.
   * Resolves after upload, but local capture/persistence never waits for upload.
   */
  stop(): Promise<void> {
    return this.stopLocal(false);
  }

  /**
   * Like stop(), but resolves once the audio is safe on the phone, so leaving
   * can release the microphone. The upload continues; its failure is reported
   * through onError and the recording is retained.
   */
  async stopCapture(): Promise<void> {
    const recording = await this.endCapture(false);
    if (recording && !recording.interrupted) this.uploadInBackground(recording.id);
  }

  private async stopLocal(hostStopped: boolean): Promise<void> {
    const recording = await this.endCapture(hostStopped);
    if (recording && !recording.interrupted) await this.retryUpload(recording.id);
  }

  private endCapture(hostStopped: boolean): Promise<LocalRecording | null> {
    this.stopRevision += 1;
    this.startPending = false;
    this.admission = null;
    return this.observe(this.enqueue(async () => {
      if (hostStopped && this.active) this.closedTakes.add(this.active.identity.takeId);
      return this.finishCapture();
    }));
  }

  private async finishCapture(): Promise<LocalRecording | null> {
    if (!this.active) return null;
    this.phase = "stopping";
    this.emit();
    try {
      if (this.active.durationMs === undefined) {
        const output = await this.deps.recorder.stop();
        checkDuration(output.durationMs);
        // Keep this result in memory if manifest persistence fails; retrying
        // stop must not stop an already-finalized native recorder twice.
        this.active = {
          ...this.active,
          durationMs: output.durationMs,
          state: output.interrupted ? "failed" : "available",
          ...(output.interrupted ? {
            interrupted: true,
            error: output.error || "Native capture was interrupted; retained audio may be incomplete",
          } : {}),
        };
      }
      const recording = copy(this.active);
      await this.deps.store.update(copy(recording));
      this.active = null;
      this.phase = "idle";
      this.emit();
      if (recording.interrupted) {
        this.reportError(new Error(recording.error));
        void this.status(recording, "failed");
      }
      return recording;
    } catch (error) {
      // Unknown stop outcome or unsaved duration: block a second capture and
      // retain the original manifest/file until a stop/recovery succeeds.
      this.emit();
      throw error;
    }
  }

  /** Retry only finalized retained media. Never recovers/uploads a live file. */
  retryUpload(id: string): Promise<void> {
    const pending = this.sender.inFlight.get(id);
    if (pending) return pending;
    if (!this.recovered) return this.refuse("Call recoverRetained before recording or discarding");
    if (this.active?.id === id) return this.refuse("Cannot upload an active recording");
    return this.sender.send(id);
  }

  /** Explicit user action; never discard a live capture or an in-flight upload. */
  discard(id: string): Promise<void> {
    return this.observe(this.enqueue(async () => {
      this.requireRecovery();
      if (this.active?.id === id) throw new Error("Cannot discard an active recording");
      if (this.sender.inFlight.has(id)) throw new Error("Cannot discard an uploading recording");
      await this.sender.discard(id);
    }));
  }
}
