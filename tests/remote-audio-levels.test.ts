import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { RemoteParticipant } from "livekit-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRemoteAudioLevels } from "@/hooks/useRemoteAudioLevels";
import type { ParticipantVolume } from "@/lib/participant-volume";

// Chrome scales getStats' audioLevel by the element's playback volume, so for
// anyone turned down the meter must read the received audio itself.

const contexts: Array<{ close: ReturnType<typeof vi.fn> }> = [];
let receivedPeak = 0;

class FakeAudioContext {
  sampleRate = 48_000;
  state = "running";
  close = vi.fn(async () => {});
  constructor() {
    contexts.push(this);
  }
  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
  createAnalyser() {
    return {
      fftSize: 2048,
      disconnect: vi.fn(),
      getFloatTimeDomainData: (data: Float32Array) => data.fill(-receivedPeak),
    };
  }
}

function participant(statLevel: number): RemoteParticipant {
  const track = {
    mediaStreamTrack: {},
    getRTCStatsReport: async () =>
      new Map([
        ["a", { type: "inbound-rtp", kind: "audio", audioLevel: statLevel }],
      ]),
  };
  return {
    identity: "maya",
    audioTrackPublications: new Map([["mic", { track }]]),
  } as unknown as RemoteParticipant;
}

const at = (volume: number, muted = false) =>
  new Map<string, ParticipantVolume>([["maya", { volume, muted }]]);

beforeEach(() => {
  contexts.length = 0;
  receivedPeak = 0;
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("MediaStream", class {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useRemoteAudioLevels", () => {
  it("keeps showing the real level and clipping of a muted person", async () => {
    receivedPeak = 0.95;
    const people = [participant(0)];
    const { result } = renderHook(() => useRemoteAudioLevels(people, at(60, true)));

    await waitFor(() => {
      expect(result.current.levels.get("maya")).toBeGreaterThan(100);
      expect(result.current.clipping.has("maya")).toBe(true);
    });
  });

  it("uses the browser's own reading, with no extra audio graph, at 100%", async () => {
    const people = [participant(0.5)];
    const { result } = renderHook(() => useRemoteAudioLevels(people, new Map()));

    await waitFor(() => {
      expect(result.current.levels.get("maya")).toBeGreaterThan(50);
    });
    expect(contexts).toHaveLength(0);
  });

  it("releases the extra audio graph when volume returns to 100% or on exit", async () => {
    const people = [participant(0.5)];
    const { rerender, unmount } = renderHook(
      ({ volumes }) => useRemoteAudioLevels(people, volumes),
      { initialProps: { volumes: at(30) } },
    );
    await waitFor(() => expect(contexts).toHaveLength(1));

    act(() => rerender({ volumes: at(100) }));
    await waitFor(() => expect(contexts[0].close).toHaveBeenCalledTimes(1));

    act(() => rerender({ volumes: at(30) }));
    await waitFor(() => expect(contexts).toHaveLength(2));
    unmount();
    expect(contexts[1].close).toHaveBeenCalledTimes(1);
  });

  it("keeps one audio graph while the participant list refreshes, until they leave", async () => {
    const person = participant(0.5);
    const { rerender } = renderHook(
      ({ people }) => useRemoteAudioLevels(people, at(30)),
      { initialProps: { people: [person] } },
    );
    await waitFor(() => expect(contexts).toHaveLength(1));

    // LiveKit hands over a new array whenever someone starts or stops talking.
    act(() => rerender({ people: [person] }));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(contexts).toHaveLength(1);
    expect(contexts[0].close).not.toHaveBeenCalled();

    act(() => rerender({ people: [] }));
    await waitFor(() => expect(contexts[0].close).toHaveBeenCalledTimes(1));
  });
});
