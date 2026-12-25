import { NativeModule, requireNativeModule } from "expo-modules-core";
import type {
  LocalRecorder,
  LocalRecording,
  LocalRecordingStore,
  NativeFetch,
} from "../core/contracts";

type StoppedRecording = { durationMs: number; interrupted?: boolean; error?: string };

declare class RecordingModule extends NativeModule<{
  onRecordingError: (event: { id: string; message: string }) => void;
}> {
  createId(): string;
  configureApi(origin: string, allowDevelopmentHttp: boolean): Promise<void>;
  rememberConnection(json: string): Promise<void>;
  getConnection(): Promise<string | null>;
  httpRequest(
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | null,
    credentials: string,
  ): Promise<{ status: number; body: string }>;
  listManifests(): Promise<string[]>;
  putManifest(id: string, json: string): Promise<void>;
  removeRecording(id: string): Promise<void>;
  holdRoom(): Promise<void>;
  releaseRoom(): Promise<void>;
  showSending(): Promise<void>;
  moveToBackground(): Promise<boolean>;
  isRoomHeld(): boolean;
  startRecording(id: string): Promise<void>;
  interruptRecording(message: string): Promise<void>;
  stopRecording(): Promise<StoppedRecording>;
  recoverRecording(id: string): Promise<{ durationMs: number }>;
  encodeRecording(id: string): Promise<void>;
  uploadRecording(id: string, url: string): Promise<void>;
}

export const nativeRecording = requireNativeModule<RecordingModule>("CozytrackRecording");

export const nativeFetch: NativeFetch = async (url, request) => {
  if (request.redirect !== "error") throw new Error("API redirects must be refused");
  const response = await nativeRecording.httpRequest(
    url, request.method, request.headers, request.body ?? null, request.credentials,
  );
  return {
    ok: response.status >= 200 && response.status < 300,
    status: response.status,
    url,
    redirected: false,
    json: async () => JSON.parse(response.body) as unknown,
  };
};

export const localRecorder: LocalRecorder = {
  start: (id) => nativeRecording.startRecording(id),
  stop: () => nativeRecording.stopRecording(),
  recover: (id) => nativeRecording.recoverRecording(id),
  encode: (id) => nativeRecording.encodeRecording(id),
};

export const localRecordingStore: LocalRecordingStore = {
  async list() {
    const values = await nativeRecording.listManifests();
    return values.map((value) => {
      const recording = JSON.parse(value) as LocalRecording;
      if (!recording.id || !recording.identity?.origin || !recording.identity?.segmentId) {
        throw new Error("A local recording manifest is invalid; files have been retained");
      }
      return recording;
    });
  },
  create: (recording) => nativeRecording.putManifest(recording.id, JSON.stringify(recording)),
  update: (recording) => nativeRecording.putManifest(recording.id, JSON.stringify(recording)),
  remove: (id) => nativeRecording.removeRecording(id),
};
