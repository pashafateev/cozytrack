import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import config from "../app.config";

// The recorder taps LiveKit's raw AudioRecord samples, so the Android mic mode
// decides recording quality. LiveKit 3.1.0 leaves WebRTC on VOICE_COMMUNICATION
// in call mode, which on the Galaxy A15 band-limited takes to ~8 kHz and gated
// the noise floor. patches/@livekit+react-native+3.1.0.patch changes that.
const livekitSetup = join(
  dirname(fileURLToPath(import.meta.url)),
  "../node_modules/@livekit/react-native/android/src/main/java/com/livekit/reactnative/LiveKitReactNative.kt",
);

function setupAdmSource(): string {
  const source = readFileSync(livekitSetup, "utf8");
  const start = source.indexOf("private fun setupAdm(");
  expect(start, "LiveKitReactNative.setupAdm not found").toBeGreaterThanOrEqual(0);
  return source.slice(start, source.indexOf("\n    }\n", start));
}

// conversation.test.ts mocks LiveKit, so check the installed preset itself here.
const livekitAudioSession = join(
  dirname(fileURLToPath(import.meta.url)),
  "../node_modules/@livekit/react-native/src/audio/AudioSession.ts",
);

describe("Android capture path for local recording", () => {
  it("relies on a LiveKit media preset that really means normal audio mode", () => {
    const source = readFileSync(livekitAudioSession, "utf8");
    const presets = source.slice(source.indexOf("export const AndroidAudioTypePresets"));
    const media = /\n  media: \{([^}]*)\}/.exec(presets)?.[1];
    expect(media, "AndroidAudioTypePresets.media not found").toBeDefined();
    expect(media).toContain("audioMode: 'normal'");
  });

  it("opens the mic as CAMCORDER, not the voice-call path", () => {
    const adm = setupAdmSource();
    expect(adm).toContain(".setAudioSource(MediaRecorder.AudioSource.CAMCORDER)");
  });

  it("keeps Android's hardware echo/noise effects off the shared mic stream", () => {
    const adm = setupAdmSource();
    expect(adm).toContain(".setUseHardwareAcousticEchoCanceler(false)");
    expect(adm).toContain(".setUseHardwareNoiseSuppressor(false)");
  });

  it("asks LiveKit for normal (media) audio mode instead of call mode", () => {
    const livekit = config.plugins?.find((plugin) =>
      Array.isArray(plugin) && plugin[0] === "@livekit/react-native-expo-plugin");
    expect(livekit).toBeDefined();
    expect((livekit as [string, { android: { audioType: string } }])[1].android.audioType).toBe("media");
  });
});
