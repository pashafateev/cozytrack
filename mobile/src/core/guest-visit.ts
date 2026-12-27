import type { ControlSender, ConversationTransport } from "./contracts";
import type { RecordingCoordinator } from "./recording-coordinator";

/** One stay in the room: whether host controls are followed, and how it ends. */
export class GuestVisit {
  /** The guest is in the room and not leaving; host controls and checks apply. */
  ready = false;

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
    return this.coordinator.getState().phase === "recording";
  }

  async leave(): Promise<Error | null> {
    this.ready = false;
    // Stop and durably retain capture before releasing its borrowed microphone.
    // A failed physical stop keeps ownership rather than tearing a live recorder down.
    // Encoding and upload can take minutes and continue after the room is left.
    await this.coordinator.stopCapture();
    await this.conversation.disconnect();
    return null;
  }
}
