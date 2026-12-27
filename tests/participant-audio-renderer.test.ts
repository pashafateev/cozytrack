import React from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ParticipantVolume } from "@/lib/participant-volume";

const livekit = vi.hoisted(() => ({
  tracks: [] as unknown[],
  audioTrack: vi.fn((_props: { volume?: number; muted?: boolean }) => null),
}));

vi.mock("@livekit/components-react", () => ({
  useTracks: () => livekit.tracks,
  AudioTrack: livekit.audioTrack,
}));

import { ParticipantAudioRenderer } from "@/components/ParticipantAudioRenderer";

function trackRef(identity: string, isLocal = false, kind = "audio") {
  return {
    source: "microphone",
    participant: { identity, isLocal },
    publication: { kind, trackSid: `sid-${identity}-${kind}` },
  };
}

function rendered() {
  return livekit.audioTrack.mock.calls.map(([props]) => {
    const { trackRef: ref, volume, muted } = props as unknown as {
      trackRef: ReturnType<typeof trackRef>;
      volume: number;
      muted?: boolean;
    };
    return { identity: ref.participant.identity, volume, muted };
  });
}

afterEach(() => {
  cleanup();
  livekit.audioTrack.mockClear();
});

describe("ParticipantAudioRenderer", () => {
  it("plays each remote person at their own level and never the local mic", () => {
    livekit.tracks = [
      trackRef("me", true),
      trackRef("maya"),
      trackRef("sam"),
      trackRef("lee"),
      trackRef("maya", false, "video"),
    ];
    const volumes = new Map<string, ParticipantVolume>([
      ["maya", { volume: 40, muted: false }],
      ["sam", { volume: 80, muted: true }],
    ]);

    render(React.createElement(ParticipantAudioRenderer, { volumes }));

    // `muted` stays unset: LiveKit would stop delivering the track, which
    // would also flatline that person's level meter.
    expect(rendered()).toEqual([
      { identity: "maya", volume: 0.4, muted: undefined },
      { identity: "sam", volume: 0, muted: undefined },
      { identity: "lee", volume: 1, muted: undefined },
    ]);
  });
});
