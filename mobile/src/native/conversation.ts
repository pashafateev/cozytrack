import { AndroidAudioTypePresets, AudioSession } from "@livekit/react-native";
import { mediaDevices } from "@livekit/react-native-webrtc";
import {
  LocalAudioTrack,
  Room,
  RoomEvent,
  Track,
  type RemoteParticipant,
} from "livekit-client";
import type { ControlMessage, ControlSender, ConversationTransport } from "../core/contracts";

type ConversationOptions = {
  onConnection: (state: string) => void;
  onParticipants: (names: string[]) => void;
  onError: (error: unknown) => void;
  /** Lets the microphone and connection survive a locked phone or another app. */
  keepAlive?: { start(): Promise<void>; stop(): Promise<void> };
};

/**
 * Own the one user-provided source independently of the Room. A network
 * disconnect may release a publication, never the recorder's microphone.
 */
export class LiveKitConversation implements ConversationTransport {
  private readonly room = new Room({
    stopLocalTrackOnUnpublish: false,
    publishDefaults: { forceStereo: false, dtx: false, audioPreset: { maxBitrate: 64_000 } },
  });
  private track: LocalAudioTrack | null = null;
  private closed = false;
  private readonly controlListeners = new Set<(data: unknown, sender: ControlSender) => void>();

  constructor(private readonly options: ConversationOptions) {
    this.room.on(RoomEvent.ConnectionStateChanged, (state) => options.onConnection(state));
    const roster = () => options.onParticipants(
      Array.from(this.room.remoteParticipants.values()).map((participant) =>
        participant.name || participant.identity,
      ),
    );
    this.room.on(RoomEvent.ParticipantConnected, roster);
    this.room.on(RoomEvent.ParticipantDisconnected, roster);
    this.room.on(RoomEvent.DataReceived, (bytes, participant, _kind, topic) => {
      if (topic !== "control" || !participant || bytes.byteLength > 16_384) return;
      try {
        const data: unknown = JSON.parse(new TextDecoder().decode(bytes));
        this.controlListeners.forEach((listener) => {
          listener(data, { identity: participant.identity, metadata: participant.metadata });
        });
      } catch {
        // An untrusted/malformed room packet is not a recording instruction.
      }
    });
    this.room.on(RoomEvent.MediaDevicesError, (error) => options.onError(error));
    this.room.on(RoomEvent.TrackSubscribed, (_track, _publication, participant: RemoteParticipant) => {
      roster();
      // React Native WebRTC renders remote audio natively. No HTML audio element.
      participant.setVolume(1);
    });
  }

  private requireOpen(): void {
    if (this.closed) throw new Error("This guest conversation has been released");
  }

  async connect({ url, token }: { url: string; token: string }): Promise<void> {
    this.requireOpen();
    const parsed = new URL(url);
    const local = ["localhost", "127.0.0.1", "10.0.2.2", "[::1]"].includes(parsed.hostname);
    if (parsed.username || parsed.password ||
        (parsed.protocol !== "wss:" && !(__DEV__ && local && parsed.protocol === "ws:"))) {
      throw new Error("LiveKit requires a configured wss:// URL");
    }
    try {
      // Android only allows this while the app is still on screen.
      await this.options.keepAlive?.start().catch((error: unknown) => this.options.onError(error));
      this.requireOpen();
      // The session defaults to call mode, which records from the back mic at one
      // low gain. app.config.ts audioType only covers playback, so set it here too.
      await AudioSession.configureAudio({
        android: { audioTypeOptions: AndroidAudioTypePresets.media },
      });
      await AudioSession.startAudioSession();
      this.requireOpen();
      if (!this.track) {
        // Published native code accepts these capture fields; the package's
        // TS MediaTrackConstraints currently describes only video constraints.
        const audio = {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          highpassFilter: false,
          channelCount: 1,
          sampleRate: 48000,
        } as NonNullable<Parameters<typeof mediaDevices.getUserMedia>[0]["audio"]>;
        const stream = await mediaDevices.getUserMedia({
          audio,
          video: false,
        });
        if (this.closed) {
          stream.getTracks().forEach((track) => track.stop());
          this.requireOpen();
        }
        const microphone = stream.getAudioTracks()[0];
        if (!microphone) throw new Error("No native microphone track was acquired");
        this.track = new LocalAudioTrack(
          microphone as unknown as ConstructorParameters<typeof LocalAudioTrack>[0],
          undefined,
          true, // Borrowed by LiveKit: do not stop/reacquire during reconnect.
        );
      }
      await this.room.connect(url, token);
      this.requireOpen();
      await this.room.localParticipant.publishTrack(this.track, { source: Track.Source.Microphone });
      this.requireOpen();
    } catch (error) {
      // Caller decides when to leave: keep an already-used capture alive so
      // network failure cannot destroy a locally recording take.
      if (this.closed) await this.disconnect();
      throw error;
    }
  }

  onControlMessage(handler: (data: unknown, sender: ControlSender) => void): () => void {
    this.controlListeners.add(handler);
    return () => this.controlListeners.delete(handler);
  }

  async sendControlMessage(message: ControlMessage): Promise<void> {
    await this.room.localParticipant.publishData(new TextEncoder().encode(JSON.stringify(message)), {
      reliable: true,
      topic: "control",
    });
  }

  async disconnect(): Promise<void> {
    this.closed = true;
    try {
      await this.room.disconnect(false);
    } finally {
      this.track?.stop();
      this.track = null;
      this.controlListeners.clear();
      this.room.removeAllListeners();
      try {
        await AudioSession.stopAudioSession();
      } finally {
        await this.options.keepAlive?.stop();
      }
    }
  }
}
