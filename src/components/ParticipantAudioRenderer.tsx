"use client";

import { memo } from "react";
import { AudioTrack, useTracks } from "@livekit/components-react";
import { Track } from "livekit-client";
import {
  DEFAULT_PARTICIPANT_VOLUME,
  effectiveVolume,
  type ParticipantVolumes,
} from "@/lib/participant-volume";

/**
 * LiveKit's RoomAudioRenderer with a separate playback level per person.
 *
 * The level goes through AudioTrack's `volume` prop because it is re-applied
 * after each attach; LiveKit itself forgets a stored volume of 0, which would
 * un-mute someone after a reconnect. AudioTrack's `muted` prop is avoided: it
 * stops the server sending the track, which would also flatline its meter.
 */
export const ParticipantAudioRenderer = memo(function ParticipantAudioRenderer({
  volumes,
}: {
  volumes: ParticipantVolumes;
}) {
  const tracks = useTracks(
    [Track.Source.Microphone, Track.Source.ScreenShareAudio, Track.Source.Unknown],
    { updateOnlyOn: [], onlySubscribed: true },
  ).filter(
    (ref) => !ref.participant.isLocal && ref.publication.kind === Track.Kind.Audio,
  );

  return (
    <div style={{ display: "none" }}>
      {tracks.map((ref) => (
        <AudioTrack
          key={`${ref.participant.identity}:${ref.publication.trackSid}`}
          trackRef={ref}
          volume={
            effectiveVolume(
              volumes.get(ref.participant.identity) ?? DEFAULT_PARTICIPANT_VOLUME,
            ) / 100
          }
        />
      ))}
    </div>
  );
});
