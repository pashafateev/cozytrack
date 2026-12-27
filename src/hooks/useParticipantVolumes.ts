"use client";

import { useCallback, useRef, useState } from "react";
import {
  canSetPlaybackVolume,
  loadParticipantVolumes,
  saveParticipantVolumes,
  type ParticipantVolume,
  type ParticipantVolumes,
} from "@/lib/participant-volume";

/** Per-person listening levels for one session, remembered in this browser. */
export function useParticipantVolumes(sessionId: string) {
  const [volumes, setVolumes] = useState<ParticipantVolumes>(() =>
    loadParticipantVolumes(sessionId),
  );
  const [supported] = useState(() => canSetPlaybackVolume());
  const volumesRef = useRef(volumes);

  const setVolume = useCallback(
    (identity: string, value: ParticipantVolume) => {
      const next = new Map(volumesRef.current).set(identity, value);
      volumesRef.current = next;
      setVolumes(next);
      saveParticipantVolumes(sessionId, next);
    },
    [sessionId],
  );

  return { volumes, setVolume, supported };
}
