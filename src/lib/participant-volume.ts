// How loud this listener hears each remote person. Playback only: these
// settings never reach capture, the recorder or the published track.

export type ParticipantVolume = {
  /** 0-100, where 100 is the level the call delivers. */
  volume: number;
  muted: boolean;
};

export type ParticipantVolumes = ReadonlyMap<string, ParticipantVolume>;

export const DEFAULT_PARTICIPANT_VOLUME: ParticipantVolume = {
  volume: 100,
  muted: false,
};

const storageKey = (sessionId: string) =>
  `cozytrack:participant-volumes:${sessionId}`;

function isDefault({ volume, muted }: ParticipantVolume): boolean {
  return volume === DEFAULT_PARTICIPANT_VOLUME.volume && !muted;
}

/** The level actually heard, 0-100. */
export function effectiveVolume({ volume, muted }: ParticipantVolume): number {
  return muted ? 0 : volume;
}

export function toggleMuted(value: ParticipantVolume): ParticipantVolume {
  if (effectiveVolume(value) > 0) return { ...value, muted: true };
  return { volume: value.volume || DEFAULT_PARTICIPANT_VOLUME.volume, muted: false };
}

/** iPhone and iPad browsers ignore writes to an audio element's volume. */
export function canSetPlaybackVolume(
  element: { volume: number } = document.createElement("audio"),
): boolean {
  element.volume = 0.5;
  return element.volume === 0.5;
}

export function loadParticipantVolumes(
  sessionId: string,
): Map<string, ParticipantVolume> {
  const volumes = new Map<string, ParticipantVolume>();
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(storageKey(sessionId)) ?? "{}",
    );
    if (parsed === null || typeof parsed !== "object") return volumes;
    for (const [identity, saved] of Object.entries(parsed)) {
      const entry = saved as Partial<ParticipantVolume> | null;
      if (typeof entry?.volume !== "number") continue;
      volumes.set(identity, {
        volume: Math.min(100, Math.max(0, entry.volume)),
        muted: entry.muted === true,
      });
    }
  } catch {
    // Storage blocked or corrupt: everyone plays at the default level.
  }
  return volumes;
}

export function saveParticipantVolumes(
  sessionId: string,
  volumes: ParticipantVolumes,
): void {
  const changed = [...volumes].filter(([, value]) => !isDefault(value));
  try {
    if (changed.length === 0) {
      localStorage.removeItem(storageKey(sessionId));
    } else {
      localStorage.setItem(
        storageKey(sessionId),
        JSON.stringify(Object.fromEntries(changed)),
      );
    }
  } catch {
    // Storage blocked or full: the setting still applies until a refresh.
  }
}
