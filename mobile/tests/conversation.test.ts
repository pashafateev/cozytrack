import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => {
  const state = {
    source: { stop: vi.fn() },
    configureAudio: vi.fn(async (_config: unknown) => {}),
    startSession: vi.fn(async () => {}),
    stopSession: vi.fn(async () => {}),
    getUserMedia: vi.fn<() => Promise<{
      getTracks(): { stop(): void }[];
      getAudioTracks(): { stop(): void }[];
    }>>(),
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    publishTrack: vi.fn(async () => {}),
    publishData: vi.fn(async () => {}),
    options: null as Record<string, unknown> | null,
    localTrack: null as { stop(): void } | null,
  };
  return state;
});

vi.mock("@livekit/react-native", () => ({
  AndroidAudioTypePresets: { media: { audioMode: "normal" }, communication: { audioMode: "inCommunication" } },
  AudioSession: {
    configureAudio: mock.configureAudio,
    startAudioSession: mock.startSession,
    stopAudioSession: mock.stopSession,
  },
}));
vi.mock("@livekit/react-native-webrtc", () => ({
  mediaDevices: { getUserMedia: mock.getUserMedia },
}));
vi.mock("livekit-client", () => ({
  RoomEvent: {
    ConnectionStateChanged: "connection", ParticipantConnected: "join", ParticipantDisconnected: "leave",
    DataReceived: "data", MediaDevicesError: "error", TrackSubscribed: "track",
  },
  Track: { Source: { Microphone: "microphone" } },
  LocalAudioTrack: class {
    constructor(public track: { stop(): void }, _constraints: unknown, public userProvided: boolean) {
      mock.localTrack = this;
    }
    stop() { this.track.stop(); }
  },
  Room: class {
    constructor(options: Record<string, unknown>) { mock.options = options; }
    on() {}
    removeAllListeners() {}
    remoteParticipants = new Map();
    localParticipant = { publishTrack: mock.publishTrack, publishData: mock.publishData };
    connect = mock.connect;
    disconnect = mock.disconnect;
  },
}));

import { LiveKitConversation } from "../src/native/conversation";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const options = { onConnection: vi.fn(), onParticipants: vi.fn(), onError: vi.fn() };
const endpoint = { url: "wss://room.example", token: "room-token" };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("__DEV__", false);
  mock.startSession.mockImplementation(async () => {});
  mock.connect.mockImplementation(async () => {});
  mock.getUserMedia.mockImplementation(async () => ({
    getTracks: () => [mock.source],
    getAudioTracks: () => [mock.source],
  }));
});

describe("Android audio session", () => {
  // LiveKit's AudioSession defaults to call mode with speakerphone, separately from
  // app.config.ts audioType. On the Galaxy A15 that recorded from the back mic at
  // one low gain (~23 dB quieter), whatever mic source was requested.
  it("selects normal audio mode before the session and mic open", async () => {
    await new LiveKitConversation(options).connect(endpoint);

    expect(mock.configureAudio).toHaveBeenCalledExactlyOnceWith({
      android: { audioTypeOptions: { audioMode: "normal" } },
    });
    const configured = mock.configureAudio.mock.invocationCallOrder[0];
    expect(configured).toBeLessThan(mock.startSession.mock.invocationCallOrder[0]);
    expect(configured).toBeLessThan(mock.getUserMedia.mock.invocationCallOrder[0]);
  });
});

describe("keeping the room alive while the phone is locked", () => {
  const keepAlive = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };

  it("holds the room before the mic opens, and releases it after the mic stops", async () => {
    const transport = new LiveKitConversation({ ...options, keepAlive });
    await transport.connect(endpoint);
    expect(keepAlive.start).toHaveBeenCalledOnce();
    expect(keepAlive.start.mock.invocationCallOrder[0])
      .toBeLessThan(mock.getUserMedia.mock.invocationCallOrder[0]);
    expect(keepAlive.stop).not.toHaveBeenCalled();

    await transport.disconnect();
    expect(keepAlive.stop).toHaveBeenCalledOnce();
    expect(keepAlive.stop.mock.invocationCallOrder[0])
      .toBeGreaterThan(mock.source.stop.mock.invocationCallOrder[0]);
  });

  it("releases the room even when leaving fails", async () => {
    const transport = new LiveKitConversation({ ...options, keepAlive });
    await transport.connect(endpoint);
    mock.disconnect.mockRejectedValueOnce(new Error("network lost"));
    await expect(transport.disconnect()).rejects.toThrow("network lost");
    expect(keepAlive.stop).toHaveBeenCalledOnce();
  });

  it("still joins, and says so, when Android refuses to hold the room", async () => {
    const refused = new Error("not allowed");
    keepAlive.start.mockRejectedValueOnce(refused);
    await new LiveKitConversation({ ...options, keepAlive }).connect(endpoint);
    expect(options.onError).toHaveBeenCalledWith(refused);
    expect(mock.publishTrack).toHaveBeenCalledOnce();
  });
});

describe("native conversation ownership", () => {
  it("borrows the same user-provided microphone and never asks Room to stop it", async () => {
    const transport = new LiveKitConversation(options);
    await transport.connect(endpoint);
    expect(mock.options?.stopLocalTrackOnUnpublish).toBe(false);
    expect(mock.localTrack).toMatchObject({ userProvided: true });
    expect(mock.getUserMedia).toHaveBeenCalledWith({
      audio: expect.objectContaining({ echoCancellation: false, autoGainControl: false, noiseSuppression: false }),
      video: false,
    });
    await transport.disconnect();
    expect(mock.disconnect).toHaveBeenCalledWith(false);
    expect(mock.source.stop).toHaveBeenCalledOnce();
  });

  it("does not open the microphone if released during audio-session startup", async () => {
    const pending = deferred<void>();
    mock.startSession.mockImplementationOnce(() => pending.promise);
    const transport = new LiveKitConversation(options);
    const joining = transport.connect(endpoint);
    const result = expect(joining).rejects.toThrow("released");
    await transport.disconnect();
    pending.resolve();
    await result;
    expect(mock.getUserMedia).not.toHaveBeenCalled();
    expect(mock.publishTrack).not.toHaveBeenCalled();
  });

  it("stops a microphone acquired after cancellation instead of publishing it", async () => {
    const pending = deferred<Awaited<ReturnType<typeof mock.getUserMedia>>>();
    mock.getUserMedia.mockImplementationOnce(() => pending.promise);
    const transport = new LiveKitConversation(options);
    const joining = transport.connect(endpoint);
    const result = expect(joining).rejects.toThrow("released");
    await vi.waitFor(() => expect(mock.getUserMedia).toHaveBeenCalledOnce());
    await transport.disconnect();
    pending.resolve({ getTracks: () => [mock.source], getAudioTracks: () => [mock.source] });
    await result;
    expect(mock.source.stop).toHaveBeenCalledOnce();
    expect(mock.publishTrack).not.toHaveBeenCalled();
  });

  it("does not publish after cancellation while the room is connecting", async () => {
    const pending = deferred<void>();
    mock.connect.mockImplementationOnce(() => pending.promise);
    const transport = new LiveKitConversation(options);
    const joining = transport.connect(endpoint);
    const result = expect(joining).rejects.toThrow("released");
    await vi.waitFor(() => expect(mock.connect).toHaveBeenCalledOnce());
    await transport.disconnect();
    pending.resolve();
    await result;
    expect(mock.publishTrack).not.toHaveBeenCalled();
    expect(mock.source.stop).toHaveBeenCalledOnce();
  });

  it("does not release the source merely because the network connection fails", async () => {
    mock.connect.mockRejectedValueOnce(new Error("network lost"));
    const transport = new LiveKitConversation(options);
    await expect(transport.connect(endpoint)).rejects.toThrow("network lost");
    expect(mock.source.stop).not.toHaveBeenCalled();
    await transport.disconnect();
    expect(mock.source.stop).toHaveBeenCalledOnce();
  });

  it("refuses insecure non-development LiveKit endpoints before opening audio", async () => {
    const transport = new LiveKitConversation(options);
    await expect(transport.connect({ ...endpoint, url: "ws://remote.example" })).rejects.toThrow("wss://");
    expect(mock.startSession).not.toHaveBeenCalled();
  });
});
