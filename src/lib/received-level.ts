export type ReceivedLevelReader = {
  track: MediaStreamTrack;
  /** Peak of the last ~100 ms, 0..1: the same scale as getStats' audioLevel. */
  read: () => number;
  dispose: () => void;
};

/**
 * Reads a received track's level before playback volume is applied.
 *
 * Listen-only: the graph has no output, so it cannot change what is heard.
 */
export function createReceivedLevelReader(
  track: MediaStreamTrack,
): ReceivedLevelReader {
  const context = new AudioContext();
  const source = context.createMediaStreamSource(new MediaStream([track]));
  const analyser = context.createAnalyser();
  analyser.fftSize = 8192;
  source.connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  const recent = Math.min(samples.length, Math.ceil(context.sampleRate / 10));

  return {
    track,
    read: () => {
      if (context.state === "suspended") void context.resume().catch(() => {});
      analyser.getFloatTimeDomainData(samples);
      let peak = 0;
      for (let i = samples.length - recent; i < samples.length; i += 1) {
        peak = Math.max(peak, Math.abs(samples[i]));
      }
      return Math.min(1, peak);
    },
    dispose: () => {
      source.disconnect();
      void context.close().catch(() => {});
    },
  };
}
