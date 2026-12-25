type NativeHold = {
  holdRoom(): Promise<void>;
  releaseRoom(): Promise<void>;
  /** The room is left and the microphone is off, but audio is still being sent. */
  showSending(): Promise<void>;
};

/**
 * Keeps the app running off screen while the guest is in the room and, after
 * they leave, until recordings already on their way to the host are settled.
 */
export class RoomHold {
  private visit = 0;

  constructor(
    private readonly native: NativeHold,
    private readonly uploads: ReadonlyMap<string, Promise<void>>,
  ) {}

  start(): Promise<void> {
    this.visit += 1;
    return this.native.holdRoom();
  }

  /** Never waits for an upload: the caller is leaving the room. */
  async stop(): Promise<void> {
    const visit = this.visit;
    if (this.uploads.size === 0) return this.native.releaseRoom();
    void Promise.allSettled([...this.uploads.values()]).then(async () => {
      // A guest who rejoined meanwhile owns the hold now.
      if (visit === this.visit) await this.native.releaseRoom();
    }).catch(() => { /* Android also ends the hold when the app closes. */ });
    await this.native.showSending();
  }
}
