import { useEffect, useRef, useState } from "react";
import {
  Alert,
  AppState,
  BackHandler,
  Button,
  PermissionsAndroid,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type { GuestIdentity, LocalRecording } from "./core/contracts";
import { RecordingCoordinator } from "./core/recording-coordinator";
import { RoomHold } from "./core/room-hold";
import { HttpSessionApi } from "./core/session-api";
import { LiveKitConversation } from "./native/conversation";
import { localRecorder, localRecordingStore, nativeFetch, nativeRecording } from "./native/recording";

type SavedConnection = { origin: string; livekitUrl: string; sessionId: string; name: string };
type GuestSession = {
  api: HttpSessionApi;
  guest: GuestIdentity;
  coordinator: RecordingCoordinator;
  conversation: LiveKitConversation;
  ready: boolean;
  reconciling: boolean;
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : "Guest operation failed; local recordings are retained";
}

/**
 * Intentionally small guest-only device harness. No host login, Record button,
 * take mutation, finalization, browser UI, or microphone mute/restart controls.
 */
export default function App() {
  const [origin, setOrigin] = useState("");
  const [livekitUrl, setLivekitUrl] = useState("");
  const [inviteUrl, setInviteUrl] = useState("");
  const [name, setName] = useState("");
  const [saved, setSaved] = useState<SavedConnection | null>(null);
  const [connected, setConnected] = useState(false);
  const [connection, setConnection] = useState("Not connected");
  const [phase, setPhase] = useState("idle");
  const [participants, setParticipants] = useState<string[]>([]);
  const [backups, setBackups] = useState<LocalRecording[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const session = useRef<GuestSession | null>(null);
  const joinRevision = useRef(0);
  const acting = useRef(false);
  const foreground = useRef(AppState.currentState === "active");
  const alive = useRef(true);
  // Outlives a visit to the room: a take may still be on its way after leaving.
  const uploads = useRef(new Map<string, Promise<void>>()).current;
  const hold = useRef(new RoomHold(nativeRecording, uploads)).current;
  // Once in a room, Android lets the app keep recording off screen.
  const canRecord = () => foreground.current || nativeRecording.isRoomHeld();

  async function refreshBackups() {
    const recordings = await localRecordingStore.list();
    if (alive.current) setBackups(recordings);
  }

  async function reconcile() {
    const current = session.current;
    if (!current?.ready || !canRecord() || current.reconciling) return;
    current.reconciling = true;
    try {
      const retrying = current.coordinator.needsStartRetry();
      await current.coordinator.catchUp();
      if (retrying && alive.current) setError(null);
      await refreshBackups();
    } catch (failure) {
      if (alive.current) setError(message(failure));
    } finally {
      current.reconciling = false;
    }
  }

  async function stopInterrupted(reason: string) {
    const current = session.current;
    if (!current) return;
    await nativeRecording.interruptRecording(reason);
    await current.coordinator.stop();
    await refreshBackups();
  }

  useEffect(() => {
    alive.current = true;
    void (async () => {
      try {
        await refreshBackups();
        const json = await nativeRecording.getConnection();
        if (!json || !alive.current) return;
        const value = JSON.parse(json) as SavedConnection;
        setSaved(value);
        setOrigin(value.origin);
        setLivekitUrl(value.livekitUrl);
        setName(value.name);
      } catch (failure) {
        if (alive.current) setError(message(failure));
      }
    })();
    const nativeErrors = nativeRecording.addListener("onRecordingError", ({ id, message: reason }) => {
      if (session.current?.coordinator.getState().active?.id !== id) return;
      if (alive.current) setError(reason);
      void session.current?.coordinator.stop().then(refreshBackups).catch((failure: unknown) => {
        if (alive.current) setError(message(failure));
      });
    });
    const appState = AppState.addEventListener("change", (state) => {
      foreground.current = state === "active";
      if (foreground.current) {
        void reconcile();
      } else if (!canRecord()) {
        void stopInterrupted("App left the foreground; local audio may be incomplete").catch((failure) => {
          if (alive.current) setError(message(failure));
        });
      }
    });
    // Poll only an existing capture for a missed host stop. Idle polling after
    // a persistent mic/codec failure would create a new server segment every
    // five seconds. New starts use host hints, join/reconnect/resume, or the
    // explicit reconciliation action.
    const timer = setInterval(() => {
      if (session.current?.coordinator.getState().phase === "recording") void reconcile();
    }, 5000);
    // The host sends its start once. If the network failed at that moment, try
    // again soon: every second until it works is missing from the take.
    const startRetry = setInterval(() => {
      if (session.current?.coordinator.needsStartRetry()) void reconcile();
    }, 2000);
    return () => {
      alive.current = false;
      joinRevision.current += 1;
      clearInterval(timer);
      clearInterval(startRetry);
      nativeErrors.remove();
      appState.remove();
      const current = session.current;
      session.current = null;
      if (current) {
        current.ready = false;
        void nativeRecording.interruptRecording("Guest screen was released; local audio may be incomplete")
          .then(() => current.coordinator.stopCapture())
          .finally(() => current.conversation.disconnect())
          .catch(() => { /* The native manifest remains discoverable on restart. */ });
      }
    };
  }, []);

  useEffect(() => {
    if (!connected) return;
    // Android's default closes the screen, which would leave the room and end the take.
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      void nativeRecording.moveToBackground();
      return true;
    });
    return () => back.remove();
  }, [connected]);

  async function run(action: () => Promise<void>) {
    if (acting.current) return;
    acting.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      if (alive.current) setError(message(failure));
    } finally {
      acting.current = false;
      if (alive.current) setBusy(false);
    }
  }

  async function join() {
    if (session.current) throw new Error("Leave the current guest session first");
    const revision = ++joinRevision.current;
    const requireJoining = () => {
      if (!alive.current || !foreground.current || revision !== joinRevision.current) {
        throw new Error("Guest join was cancelled before admission completed");
      }
    };
    requireJoining();
    const permission = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
    requireJoining();
    if (permission !== PermissionsAndroid.RESULTS.GRANTED) throw new Error("Microphone permission is required");
    if (Number(Platform.Version) >= 31) {
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT);
      requireJoining();
    }
    if (Number(Platform.Version) >= 33) {
      // Shows that the microphone stays on off screen. Recording works if refused.
      await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS);
      requireJoining();
    }
    const api = new HttpSessionApi({ origin: origin.trim(), fetch: nativeFetch, allowInsecureDevelopment: __DEV__ });
    await nativeRecording.configureApi(api.origin, __DEV__);
    requireJoining();
    const guest = inviteUrl.trim()
      ? await api.acceptInvite(inviteUrl.trim(), name.trim())
      : saved && saved.origin === api.origin
        ? await api.getGuest(saved.sessionId)
        : null;
    requireJoining();
    if (!guest) throw new Error("Paste a guest invite for this server to join");

    let current: GuestSession | null = null;
    let lastActive: LocalRecording | null = null;
    const coordinator = new RecordingCoordinator({
      sessionApi: api,
      guest,
      recorder: localRecorder,
      store: localRecordingStore,
      uploadFile: (id, url) => nativeRecording.uploadRecording(id, url),
      uploads,
      generateId: () => nativeRecording.createId(),
      onState: (state) => {
        void refreshBackups().catch(() => { /* Shown again on the next change. */ });
        // An upload from an earlier visit still reports here; the room is not its own.
        if (session.current?.coordinator !== coordinator) return;
        if (alive.current) setPhase(state.phase);
        const recording = state.active ?? lastActive;
        if (state.active) lastActive = state.active;
        if (current?.ready && recording && state.phase !== "starting") {
          const status = state.phase === "recording" ? "recording"
            : state.phase === "stopping" ? "finalizing" : "connected";
          void current.conversation.sendControlMessage({
            type: "recording_status",
            state: status,
            takeId: recording.identity.takeId,
            sessionStartedAt: recording.identity.sessionStartedAt,
          }).catch(() => { /* HTTP participant status remains the durable signal. */ });
        }
      },
      onError: (failure) => {
        if (alive.current) setError(message(failure));
      },
    });
    const conversation = new LiveKitConversation({
      onConnection: (state) => {
        if (alive.current) setConnection(state);
        if (state === "connected") void reconcile();
      },
      onParticipants: (names) => { if (alive.current) setParticipants(names); },
      onError: (failure) => { if (alive.current) setError(message(failure)); },
      keepAlive: hold,
    });
    conversation.onControlMessage((data, sender) => {
      if (!current?.ready || !canRecord()) return;
      void coordinator.handleControl(data, sender).then(refreshBackups).catch((failure) => {
        if (alive.current) setError(message(failure));
      });
    });
    current = { api, guest, coordinator, conversation, ready: false, reconciling: false };
    session.current = current;
    try {
      await coordinator.recoverRetained();
      requireJoining();
      await refreshBackups();
      const token = await api.getLiveKitToken(guest.sessionId, guest.name);
      requireJoining();
      await conversation.connect({ url: livekitUrl.trim(), token });
      requireJoining();
      const connection = { origin: api.origin, livekitUrl: livekitUrl.trim(), sessionId: guest.sessionId, name: guest.name };
      // Store no invite token, room JWT, recording token, or cookie in this UI preference.
      await nativeRecording.rememberConnection(JSON.stringify(connection));
      requireJoining();
      current.ready = true;
      setSaved(connection);
      setInviteUrl("");
      setConnected(true);
      await reconcile();
    } catch (failure) {
      current.ready = false;
      try {
        await coordinator.stopCapture();
      } finally {
        await conversation.disconnect();
        if (session.current === current) session.current = null;
      }
      throw failure;
    }
  }

  async function leave() {
    const current = session.current;
    if (!current) return;
    joinRevision.current += 1;
    current.ready = false;
    // Stop and durably retain capture before releasing its borrowed microphone.
    // A failed physical stop keeps ownership rather than tearing a live recorder down.
    // Encoding and upload can take minutes and continue after the room is left.
    await current.coordinator.stopCapture();
    await current.conversation.disconnect();
    session.current = null;
    setConnected(false);
    setParticipants([]);
    setConnection("Not connected");
    await refreshBackups();
  }

  return (
    <SafeAreaView style={styles.page}>
      <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Cozytrack guest pilot</Text>
        <Text style={styles.warning}>
          Technical feasibility build — not production recording support. Use headphones.
          Recording continues while the phone is locked or another app is open; closing the app stops it.
          Bluetooth quality is not verified.
          Do not use this build for irreplaceable takes.
          Local copies are lost if the app is uninstalled or its data is cleared.
        </Text>
        {!connected ? (
          <View style={styles.section}>
            <Text>API origin (HTTPS)</Text>
            <TextInput style={styles.input} value={origin} onChangeText={setOrigin} editable={!busy}
              autoCapitalize="none" autoCorrect={false} placeholder="https://your-cozytrack-server" />
            <Text>LiveKit server (WSS, provided by the host/operator)</Text>
            <TextInput style={styles.input} value={livekitUrl} onChangeText={setLivekitUrl} editable={!busy}
              autoCapitalize="none" autoCorrect={false} placeholder="wss://your-livekit-server" />
            <Text>Existing guest invite URL</Text>
            <TextInput style={styles.input} value={inviteUrl} onChangeText={setInviteUrl} editable={!busy}
              autoCapitalize="none" autoCorrect={false} placeholder="Paste the host's invite link" />
            <Text>Your name</Text>
            <TextInput style={styles.input} value={name} onChangeText={setName} editable={!busy} maxLength={80} />
            <Button title={saved && !inviteUrl ? "Rejoin saved guest session" : "Join as guest"}
              disabled={busy || !origin || !livekitUrl || (!inviteUrl && !saved)}
              onPress={() => void run(join)} />
          </View>
        ) : (
          <View style={styles.section}>
            <Text>Room: {connection}</Text>
            <Text accessibilityLiveRegion="polite">Local recording: {phase}</Text>
            <Text>The desktop host starts and stops the take.</Text>
            <Text>Other participants: {participants.join(", ") || "None yet"}</Text>
            <Button title="Leave room" disabled={busy} onPress={() => void run(leave)} />
            <Button title="Reconcile recording state" disabled={busy} onPress={() => void run(reconcile)} />
          </View>
        )}
        {busy && <Text accessibilityLiveRegion="polite">Working… local recordings are retained until verified complete.</Text>}
        {error && <Text accessibilityRole="alert" style={styles.error}>{error}</Text>}
        <Text style={styles.heading}>Local recovery</Text>
        <Text>Interrupted recordings may be incomplete. Recovery is explicit; it does not restart or stop the host's take.</Text>
        {backups.length === 0 && <Text>No retained local recordings.</Text>}
        {backups.map((backup) => (
          <View key={backup.id} style={styles.section}>
            <Text>{backup.identity.participantName} — {backup.identity.sessionId.slice(0, 8)}</Text>
            <Text>{backup.identity.origin} · {backup.state}{backup.interrupted ? " · interrupted" : ""}</Text>
            {backup.state === "uploading" && <Text>Sending to the studio. Keep the app open until this disappears.</Text>}
            <Text selectable>Local recovery ID: {backup.id}</Text>
            {backup.error && <Text style={styles.error}>{backup.error}</Text>}
            <Button title="Retry retained recording upload"
              disabled={busy || backup.state === "uploading" || !connected || session.current?.api.origin !== backup.identity.origin || phase !== "idle"}
              onPress={() => Alert.alert("Upload retained audio?", "An interrupted recording may be incomplete. Keep your local copy until transfer is verified.", [
                { text: "Cancel", style: "cancel" },
                // Not run(): that would disable Leave until the upload settles.
                { text: "Retry upload", onPress: () => {
                  void session.current?.coordinator.retryUpload(backup.id).catch(() => { /* Reported by onError. */ });
                } },
              ])} />
            <Button title="Discard local copy" disabled={busy || backup.state === "uploading" || phase !== "idle"}
              onPress={() => Alert.alert("Permanently discard local audio?", "This removes the only local recovery copy. It cannot be undone.", [
                { text: "Cancel", style: "cancel" },
                { text: "Discard", style: "destructive", onPress: () => void run(async () => {
                  if (uploads.has(backup.id)) throw new Error("Cannot discard a recording that is being sent");
                  if (session.current) await session.current.coordinator.discard(backup.id);
                  else await localRecordingStore.remove(backup.id);
                  await refreshBackups();
                }) },
              ])} />
          </View>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1, backgroundColor: "#faf8f5" },
  content: { padding: 20, gap: 14 },
  title: { fontSize: 24, fontWeight: "700", color: "#241e32" },
  heading: { fontSize: 18, fontWeight: "600", marginTop: 12 },
  section: { padding: 14, borderWidth: 1, borderColor: "#c7c1ce", borderRadius: 8, gap: 10 },
  input: { borderWidth: 1, borderColor: "#8d8795", borderRadius: 6, padding: 10, color: "#241e32" },
  warning: { backgroundColor: "#fff0cf", padding: 12, color: "#614b13", lineHeight: 21 },
  error: { color: "#9a1f2c" },
});
