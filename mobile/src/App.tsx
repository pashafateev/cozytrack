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
import { GuestVisit } from "./core/guest-visit";
import { RecordingCoordinator } from "./core/recording-coordinator";
import { RecordingSender } from "./core/recording-sender";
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
  visit: GuestVisit;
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
  // The server the native HTTP client is set up for. It serves one at a time.
  const server = useRef<HttpSessionApi | null>(null);
  const startup = useRef<Promise<void>>(Promise.resolve());
  // One for the app's lifetime: recordings are sent with or without a room.
  const [sender] = useState(() => new RecordingSender({
    store: localRecordingStore,
    recorder: localRecorder,
    uploadFile: (id, url) => nativeRecording.uploadRecording(id, url),
    apiFor: (requested) => server.current?.origin === requested ? server.current : null,
    capturing: () => session.current?.coordinator.liveCapture() ?? null,
    onChange: () => { void refreshBackups().catch(() => { /* Shown again on the next change. */ }); },
    onError: (failure) => { if (alive.current) setError(message(failure)); },
  }));
  const hold = useRef(new RoomHold(nativeRecording, sender.inFlight)).current;
  // Once in a room, Android lets the app keep recording off screen.
  const canRecord = () => foreground.current || nativeRecording.isRoomHeld();

  async function refreshBackups() {
    const recordings = await localRecordingStore.list();
    if (alive.current) setBackups(recordings);
  }

  /** Recordings made on another server wait until the phone is set up for it again. */
  async function configureServer(value: string): Promise<HttpSessionApi> {
    const api = new HttpSessionApi({ origin: value, fetch: nativeFetch, allowInsecureDevelopment: __DEV__ });
    await nativeRecording.configureApi(api.origin, __DEV__);
    server.current = api;
    return api;
  }

  async function reconcile() {
    const current = session.current;
    if (!current?.visit.ready || !canRecord() || current.reconciling) return;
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
    startup.current = (async () => {
      try {
        await refreshBackups();
        const json = await nativeRecording.getConnection();
        if (json && alive.current) {
          const value = JSON.parse(json) as SavedConnection;
          setSaved(value);
          setOrigin(value.origin);
          setLivekitUrl(value.livekitUrl);
          setName(value.name);
          await configureServer(value.origin);
        }
      } catch (failure) {
        if (alive.current) setError(message(failure));
      }
      // Recordings kept from earlier are sent now: no room or microphone is needed.
      if (alive.current) await sender.start();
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
        void sender.wake();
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
      if (session.current?.visit.needsRegularCheck()) void reconcile();
    }, 5000);
    // The host sends its start once. If the network failed at that moment, try
    // again soon: every second until it works is missing from the take.
    const startRetry = setInterval(() => {
      if (session.current?.coordinator.needsStartRetry()) void reconcile();
    }, 2000);
    return () => {
      alive.current = false;
      sender.stop();
      joinRevision.current += 1;
      clearInterval(timer);
      clearInterval(startRetry);
      nativeErrors.remove();
      appState.remove();
      const current = session.current;
      session.current = null;
      if (current) {
        current.visit.ready = false;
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
    await startup.current;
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
    const api = await configureServer(origin.trim());
    requireJoining();
    const guest = inviteUrl.trim()
      ? await api.acceptInvite(inviteUrl.trim(), name.trim())
      : saved && saved.origin === api.origin
        ? await api.getGuest(saved.sessionId)
        : null;
    requireJoining();
    if (!guest) throw new Error("Paste a guest invite for this server to join");
    // Recordings that waited for this server, or for a valid sign-in, can go now.
    void sender.wake({ signedIn: true });

    let current: GuestSession | null = null;
    let lastActive: LocalRecording | null = null;
    const coordinator = new RecordingCoordinator({
      sessionApi: api,
      guest,
      recorder: localRecorder,
      store: localRecordingStore,
      uploadFile: (id, url) => nativeRecording.uploadRecording(id, url),
      sender,
      generateId: () => nativeRecording.createId(),
      onState: (state) => {
        void refreshBackups().catch(() => { /* Shown again on the next change. */ });
        // A visit that is over no longer speaks for the room.
        if (session.current?.coordinator !== coordinator) return;
        if (alive.current) setPhase(state.phase);
        const recording = state.active ?? lastActive;
        if (state.active) lastActive = state.active;
        if (current?.visit.ready && recording && state.phase !== "starting") {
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
        if (state === "connected") {
          void reconcile();
          void sender.wake();
        }
      },
      onParticipants: (names) => { if (alive.current) setParticipants(names); },
      onError: (failure) => { if (alive.current) setError(message(failure)); },
      keepAlive: hold,
    });
    const visit = new GuestVisit(coordinator, conversation, canRecord);
    conversation.onControlMessage((data, sender) => {
      void visit.handleControl(data, sender).then(refreshBackups).catch((failure) => {
        if (alive.current) setError(message(failure));
      });
    });
    current = { api, guest, coordinator, conversation, visit, reconciling: false };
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
      visit.ready = true;
      setSaved(connection);
      setInviteUrl("");
      setConnected(true);
      await reconcile();
    } catch (failure) {
      visit.ready = false;
      try {
        await coordinator.stopCapture();
      } finally {
        try {
          await conversation.disconnect();
        } finally {
          if (session.current === current) session.current = null;
        }
      }
      throw failure;
    }
  }

  async function leave() {
    const current = session.current;
    if (!current) return;
    joinRevision.current += 1;
    // Throws only if the guest is still in the room; otherwise the visit is over.
    const problem = await current.visit.leave();
    session.current = null;
    setConnected(false);
    setPhase("idle");
    setParticipants([]);
    setConnection("Not connected");
    // Also recovers a take whose details could not be saved on the way out.
    void sender.wake();
    await refreshBackups().catch((failure: unknown) => { if (!problem) throw failure; });
    if (problem) throw problem;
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
        <Text>
          Finished recordings are sent to the studio automatically, also after you leave the room.
          A recording that was cut short may be incomplete and is only sent when you press Retry.
        </Text>
        {backups.length === 0 && <Text>No retained local recordings.</Text>}
        {backups.map((backup) => {
          const outlook = sender.describe(backup);
          return (
            <View key={backup.id} style={styles.section}>
              <Text>{backup.identity.participantName} — {backup.identity.sessionId.slice(0, 8)}</Text>
              <Text>{backup.identity.origin} · {backup.state}{backup.interrupted ? " · interrupted" : ""}</Text>
              <Text selectable>Local recovery ID: {backup.id}</Text>
              {backup.error && <Text style={styles.error}>{backup.error}</Text>}
              {outlook.note && <Text>{outlook.note}</Text>}
              <Button title="Retry retained recording upload" disabled={busy || !outlook.canSend}
                onPress={() => Alert.alert("Upload retained audio?", "An interrupted recording may be incomplete. Keep your local copy until transfer is verified.", [
                  { text: "Cancel", style: "cancel" },
                  // Not run(): that would disable Join and Leave until the upload settles.
                  { text: "Retry upload", onPress: () => {
                    void sender.send(backup.id).catch(() => { /* Reported by onError. */ });
                  } },
                ])} />
              <Button title="Discard local copy" disabled={busy || !outlook.canDiscard}
                onPress={() => Alert.alert("Permanently discard local audio?", "This removes the only local recovery copy. It cannot be undone.", [
                  { text: "Cancel", style: "cancel" },
                  { text: "Discard", style: "destructive", onPress: () => void run(() => sender.discard(backup.id)) },
                ])} />
            </View>
          );
        })}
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
