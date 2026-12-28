import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canSetPlaybackVolume,
  DEFAULT_PARTICIPANT_VOLUME,
  effectiveVolume,
  loadParticipantVolumes,
  saveParticipantVolumes,
  toggleMuted,
} from "@/lib/participant-volume";

let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("participant volume storage", () => {
  it("round-trips settings per session", () => {
    saveParticipantVolumes("s1", new Map([["maya", { volume: 40, muted: true }]]));

    expect(loadParticipantVolumes("s1").get("maya")).toEqual({
      volume: 40,
      muted: true,
    });
    expect(loadParticipantVolumes("s2").size).toBe(0);
  });

  it("stores nothing for people at the default level", () => {
    saveParticipantVolumes("s1", new Map([["maya", { volume: 40, muted: false }]]));
    saveParticipantVolumes("s1", new Map([["maya", DEFAULT_PARTICIPANT_VOLUME]]));

    expect(store.size).toBe(0);
  });

  it.each(["not json", "null", "[]", '{"maya":null}', '{"maya":{"volume":"x"}}'])(
    "ignores corrupt saved data: %s",
    (raw) => {
      saveParticipantVolumes("s1", new Map([["maya", { volume: 1, muted: false }]]));
      const [key] = store.keys();
      store.set(key, raw);

      expect(loadParticipantVolumes("s1").size).toBe(0);
    },
  );

  it("never loads a level above 100% or below 0%", () => {
    saveParticipantVolumes(
      "s1",
      new Map([
        ["loud", { volume: 900, muted: true }],
        ["quiet", { volume: -5, muted: false }],
      ]),
    );

    const loaded = loadParticipantVolumes("s1");
    expect(loaded.get("loud")?.volume).toBe(100);
    expect(loaded.get("quiet")?.volume).toBe(0);
  });

  it("does not throw when browser storage is unavailable", () => {
    const denied = () => {
      throw new Error("denied");
    };
    vi.stubGlobal("localStorage", {
      getItem: denied,
      setItem: denied,
      removeItem: denied,
    });

    expect(loadParticipantVolumes("s1").size).toBe(0);
    expect(() =>
      saveParticipantVolumes("s1", new Map([["maya", { volume: 1, muted: false }]])),
    ).not.toThrow();
  });
});

describe("participant volume rules", () => {
  it("is silent while muted and keeps the level for unmuting", () => {
    const muted = toggleMuted({ volume: 60, muted: false });
    expect(effectiveVolume(muted)).toBe(0);
    expect(toggleMuted(muted)).toEqual({ volume: 60, muted: false });
  });

  it("unmutes to 100% when the slider was dragged to zero", () => {
    expect(toggleMuted({ volume: 0, muted: false })).toEqual({
      volume: 100,
      muted: false,
    });
  });

  it("detects browsers that ignore playback volume", () => {
    expect(canSetPlaybackVolume({ volume: 1 })).toBe(true);
    const ignoring = Object.defineProperty({}, "volume", {
      get: () => 1,
      set: () => {},
    }) as { volume: number };
    expect(canSetPlaybackVolume(ignoring)).toBe(false);
  });
});
