import type { ExpoConfig } from "expo/config";

const config: ExpoConfig = {
  name: "Cozytrack guest pilot",
  slug: "cozytrack-guest",
  version: "0.1.0",
  orientation: "portrait",
  platforms: ["android"],
  android: {
    package: "app.cozytrack.guest.pilot",
    permissions: [
      "android.permission.RECORD_AUDIO",
      "android.permission.MODIFY_AUDIO_SETTINGS",
      "android.permission.BLUETOOTH_CONNECT",
    ],
    blockedPermissions: [
      "android.permission.CAMERA",
      "android.permission.READ_EXTERNAL_STORAGE",
      "android.permission.WRITE_EXTERNAL_STORAGE",
    ],
    // No application data (including guest credentials and local audio) in OS backups.
    allowBackup: false,
  },
  plugins: [
    ["@livekit/react-native-expo-plugin", {
      // Normal (media) audio mode, not call mode: call mode routes the shared mic
      // through the device's voice-call processing, which degrades the local take.
      // This covers playback only; src/native/conversation.ts sets the session mode.
      // See patches/@livekit+react-native+3.1.0.patch for the mic source.
      android: { audioType: "media", enableScreenShareService: false },
    }],
    ["@config-plugins/react-native-webrtc", {
      cameraPermission: false,
      microphonePermission: "Record your own microphone for the Cozytrack guest pilot.",
    }],
    ["expo-build-properties", {
      android: {
        minSdkVersion: 29,
        // HTTP is allowed only in a development build, and the native API adapter
        // separately restricts it to loopback/emulator addresses.
        usesCleartextTraffic: process.env.COZYTRACK_MOBILE_DEV_HTTP === "1",
      },
    }],
  ],
};

export default config;
