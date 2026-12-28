import type { ControlSender, ConversationTransport } from "./contracts";
import type { RecordingCoordinator } from "./recording-coordinator";

function reason(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

/** One stay in the room: whether host controls are followed, and how it ends. */
export class GuestVisit {
  /** The guest is in the room and not leaving; host controls and checks apply. */
  ready = false;
  /** The recording that a failed leave could not stop. */
  private unstoppedId: string | null = null;

  constructor(
    private readonly coordinator: RecordingCoordinator,
    private readonly conversation: Pick<ConversationTransport, "disconnect">,
    private readonly canRecord: () => boolean,
  ) {}

  async handleControl(data: unknown, sender: ControlSender): Promise<void> {
    if (!this.ready || !this.canRecord()) return;
    await this.coordinator.handleControl(data, sender);
  }

  /** Whether to ask the server regularly, in case the host's stop was missed. */
  needsRegularCheck(): boolean {
    const { phase, active } = this.coordinator.getState();
    return phase === "recording" || (active !== null && active.id === this.unstoppedId);
  }

  /**
   * Throws only if capture could not be stopped: the guest is still in the room.
   * Otherwise the visit is over, and any problem on the way out is returned.
   */
  async leave(): Promise<Error | null> {
    this.ready = false;
    const problems: string[] = [];
    try {
      // Encoding and upload can take minutes and continue after the room is left.
      await this.coordinator.stopCapture();
    } catch (error) {
      if (this.coordinator.mayHoldMicrophone()) {
        // The recorder borrows the room's microphone: never tear it down live.
        this.unstoppedId = this.coordinator.getState().active?.id ?? null;
        this.ready = true;
        throw new Error(`The recording could not be stopped, so you are still in the room. Try leaving again. (${reason(error)})`);
      }
      problems.push("You left the room, but the recording's details could not be saved. " +
        `The audio is kept on this phone. (${reason(error)})`);
    }
    try {
      await this.conversation.disconnect();
    } catch (error) {
      problems.push(`The room did not close cleanly. (${reason(error)})`);
    }
    return problems.length > 0 ? new Error(problems.join(" ")) : null;
  }
}
