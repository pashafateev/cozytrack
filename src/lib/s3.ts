import {
  S3Client,
  PutObjectCommand,
  CopyObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
  NoSuchKey,
  NotFound,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

type S3ClientConfig = NonNullable<ConstructorParameters<typeof S3Client>[0]>;
type S3Env = {
  AWS_REGION?: string;
  S3_ENDPOINT?: string;
  S3_FORCE_PATH_STYLE?: string;
  [key: string]: string | undefined;
};

function cleanEnv(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function booleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }

  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no"].includes(normalized)) {
    return false;
  }

  return undefined;
}

export function buildS3ClientConfig(
  env: S3Env = process.env,
): S3ClientConfig {
  const endpoint = cleanEnv(env.S3_ENDPOINT);
  const forcePathStyle = booleanEnv(env.S3_FORCE_PATH_STYLE) ?? Boolean(endpoint);
  const config: S3ClientConfig = {
    region: env.AWS_REGION!,
  };

  if (endpoint) {
    config.endpoint = endpoint;
  }

  if (forcePathStyle) {
    config.forcePathStyle = true;
  }

  return config;
}

export const s3 = new S3Client(buildS3ClientConfig());

const bucket = process.env.S3_BUCKET_NAME!;

// S3 key format: sessions/{sessionId}/tracks/{trackId}/{partNumber}.webm
// Final merged file: sessions/{sessionId}/tracks/{trackId}/recording.webm

export function trackPartKey(
  sessionId: string,
  trackId: string,
  partNumber: number
): string {
  return `sessions/${sessionId}/tracks/${trackId}/${partNumber}.webm`;
}

export function trackRecordingKey(
  sessionId: string,
  trackId: string
): string {
  return `sessions/${sessionId}/tracks/${trackId}/recording.webm`;
}

export function trackPrefix(sessionId: string, trackId: string): string {
  return `sessions/${sessionId}/tracks/${trackId}/`;
}

export function trackSegmentPrefix(
  sessionId: string,
  trackId: string,
  segmentId: string
): string {
  if (segmentId === trackId) {
    return trackPrefix(sessionId, trackId);
  }
  return `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/`;
}

export function trackSegmentPartKey(
  sessionId: string,
  trackId: string,
  segmentId: string,
  partNumber: number
): string {
  return `${trackSegmentPrefix(sessionId, trackId, segmentId)}${partNumber}.webm`;
}

export function trackSegmentRecordingKey(
  sessionId: string,
  trackId: string,
  segmentId: string
): string {
  if (segmentId === trackId) {
    return trackRecordingKey(sessionId, trackId);
  }
  return `${trackSegmentPrefix(sessionId, trackId, segmentId)}recording.webm`;
}

export function trackSegmentSourceRecordingKey(
  sessionId: string,
  trackId: string,
  segmentId: string
): string {
  if (segmentId === trackId) {
    return `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/recording.webm`;
  }
  return trackSegmentRecordingKey(sessionId, trackId, segmentId);
}

/**
 * Where a recorder's full recording goes when recovery has already rebuilt
 * the segment from chunk parts. Separate from the rebuilt file, so a
 * create-only upload is not blocked by it and neither file is overwritten.
 */
export function trackSegmentFullRecordingKey(
  sessionId: string,
  trackId: string,
  segmentId: string
): string {
  return `sessions/${sessionId}/tracks/${trackId}/segments/${segmentId}/full-recording.webm`;
}

/** Where files of one segment go that have a key of their own. */
function segmentFilesPrefix(
  sessionId: string,
  trackId: string,
  segmentId: string
): string {
  return `${trackPrefix(sessionId, trackId)}segments/${segmentId}/`;
}

/**
 * A new place for a segment rebuilt from its chunk parts. Never reused.
 * `again`: an earlier version may have left a stitched file at the recorder's
 * upload key, which the new key has to tell (see `leavesUploadKeyToRecorder`).
 */
export function newStitchedKey(
  sessionId: string,
  trackId: string,
  segmentId: string,
  again = false
): string {
  const folder = again ? "stitched-again" : "stitched";
  return `${segmentFilesPrefix(sessionId, trackId, segmentId)}${folder}/${crypto.randomUUID()}.webm`;
}

/**
 * Whether a rebuilt segment with this audio can only have the recorder's own
 * file at the upload key, because the stitched one never went there.
 */
export function leavesUploadKeyToRecorder(audioKey: string): boolean {
  return audioKey.includes("/stitched/");
}

/**
 * The recorder's uploads that have a key of their own, newest first:
 * `uploads/{uuid}/recording.webm`. Nothing writes there yet; reading it first
 * makes it safe to start.
 */
export async function listSegmentUploads(
  sessionId: string,
  trackId: string,
  segmentId: string
): Promise<string[]> {
  const response = await s3.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: `${segmentFilesPrefix(sessionId, trackId, segmentId)}uploads/`,
    })
  );
  return (response.Contents ?? [])
    .filter((object) => object.Key?.endsWith("/recording.webm"))
    .sort((a, b) => (b.LastModified?.getTime() ?? 0) - (a.LastModified?.getTime() ?? 0))
    .map((object) => object.Key!);
}

/** A new place for a track joined from several segments. Never reused. */
export function newTrackBuildKey(sessionId: string, trackId: string): string {
  return `${trackPrefix(sessionId, trackId)}builds/${crypto.randomUUID()}.webm`;
}

export function sessionPrefix(sessionId: string): string {
  return `sessions/${sessionId}/`;
}

export async function getPresignedPutUrl(
  key: string,
  options: { createOnly?: boolean } = {},
): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    ContentType: "audio/webm",
    IfNoneMatch: options.createOnly ? "*" : undefined,
  });
  return getSignedUrl(s3, command, { expiresIn: 3600 });
}

export async function getPresignedGetUrl(key: string): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: bucket,
    Key: key,
  });
  return getSignedUrl(s3, command, { expiresIn: 3600 });
}

export async function listTrackChunkParts(
  sessionId: string,
  trackId: string
): Promise<
  { partNumber: number; key: string; size: number; lastModified?: Date }[]
> {
  return listTrackSegmentChunkParts(sessionId, trackId, trackId);
}

export async function listTrackSegmentChunkParts(
  sessionId: string,
  trackId: string,
  segmentId: string
): Promise<
  { partNumber: number; key: string; size: number; lastModified?: Date }[]
> {
  const prefix = trackSegmentPrefix(sessionId, trackId, segmentId);
  const chunkKeyPattern = /^(\d+)\.webm$/;
  const parts: {
    partNumber: number;
    key: string;
    size: number;
    lastModified?: Date;
  }[] = [];
  let continuationToken: string | undefined;

  do {
    const response = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      })
    );

    for (const object of response.Contents ?? []) {
      const key = object.Key;
      if (!key) continue;
      const match = chunkKeyPattern.exec(key.slice(prefix.length));
      if (!match) continue;
      const partNumber = Number(match[1]);
      if (partNumber === 9999) continue;
      parts.push({
        partNumber,
        key,
        size: object.Size ?? 0,
        lastModified: object.LastModified,
      });
    }

    continuationToken = response.IsTruncated
      ? response.NextContinuationToken
      : undefined;
  } while (continuationToken);

  parts.sort((a, b) => a.partNumber - b.partNumber);
  return parts;
}

async function objectExists(key: string): Promise<boolean> {
  return (await headObject(key)) !== null;
}

async function headObject(
  key: string,
): Promise<{ size?: number; etag?: string } | null> {
  try {
    const head = await s3.send(
      new HeadObjectCommand({ Bucket: bucket, Key: key }),
    );
    return { size: head?.ContentLength, etag: head?.ETag };
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
}

function isMissingObject(error: unknown): boolean {
  if (error instanceof NotFound || error instanceof NoSuchKey) return true;
  // Some S3 implementations surface 404 as a generic error with the right
  // status code instead of NotFound. Don't swallow other failures.
  return (
    (error as { $metadata?: { httpStatusCode?: number } })?.$metadata
      ?.httpStatusCode === 404
  );
}

export async function trackRecordingExists(
  sessionId: string,
  trackId: string
): Promise<boolean> {
  return objectExists(trackRecordingKey(sessionId, trackId));
}

export async function trackSegmentRecordingExists(
  sessionId: string,
  trackId: string,
  segmentId: string
): Promise<boolean> {
  return objectExists(trackSegmentRecordingKey(sessionId, trackId, segmentId));
}

export async function trackSegmentSourceRecordingExists(
  sessionId: string,
  trackId: string,
  segmentId: string
): Promise<boolean> {
  return objectExists(
    trackSegmentSourceRecordingKey(sessionId, trackId, segmentId)
  );
}

/**
 * Moves a full recording that turned out unusable out of the way, since its
 * create-only key would refuse every later upload. `etag` is the version that
 * was checked: a good upload that took its place meanwhile is left alone. Any
 * nonempty file is kept for manual recovery under the session's normal purge
 * prefix. If the copy fails, the original stays. Call it under the session
 * lock.
 */
export async function retireInvalidFullRecording(
  sessionId: string,
  trackId: string,
  segmentId: string,
  etag: string | undefined
): Promise<void> {
  const key = trackSegmentFullRecordingKey(sessionId, trackId, segmentId);
  const head = await headObject(key);
  if (!head || head.etag !== etag) return;
  if (head.size !== 0) {
    await s3.send(new CopyObjectCommand({
      Bucket: bucket,
      CopySource: [bucket, ...key.split("/")].map(encodeURIComponent).join("/"),
      Key: key.replace(/full-recording\.webm$/, `rejected-${crypto.randomUUID()}.webm`),
    }));
  }
  await deleteObjects([key]);
}

/** Reads an object piece by piece, or returns null if there is none. */
export async function openObject(key: string): Promise<{
  size: number;
  etag?: string;
  body: AsyncIterable<Uint8Array>;
} | null> {
  try {
    const response = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: key })
    );
    if (!response.Body || response.ContentLength === undefined) {
      throw new Error(`S3 object ${key} returned empty body`);
    }
    return {
      size: response.ContentLength,
      etag: response.ETag,
      // In Node the body is a Readable, which the SDK's type leaves open.
      body: response.Body as unknown as AsyncIterable<Uint8Array>,
    };
  } catch (error) {
    if (isMissingObject(error)) return null;
    throw error;
  }
}

export async function getObjectBytes(key: string): Promise<Uint8Array> {
  const response = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key })
  );
  const body = response.Body;
  if (!body) {
    throw new Error(`S3 object ${key} returned empty body`);
  }
  return await body.transformToByteArray();
}

/**
 * Reads an inclusive byte range of an object. `totalSize` is the size of the
 * whole object when the store reports it. Pass the `etag` of an earlier read
 * as `ifMatch` to fail (HTTP 412) rather than read a replaced object.
 */
export async function getObjectRange(
  key: string,
  start: number,
  end: number,
  ifMatch?: string,
  abortSignal?: AbortSignal
): Promise<{ bytes: Uint8Array; totalSize: number | null; etag?: string }> {
  const response = await s3.send(
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      Range: `bytes=${start}-${end}`,
      ...(ifMatch ? { IfMatch: ifMatch } : {}),
    }),
    { abortSignal }
  );
  const body = response.Body;
  if (!body) {
    throw new Error(`S3 object ${key} returned empty body`);
  }
  const total = /\/(\d+)$/.exec(response.ContentRange ?? "")?.[1];
  return {
    bytes: await body.transformToByteArray(),
    totalSize: total ? Number(total) : null,
    etag: response.ETag,
  };
}

export async function putObjectBytes(
  key: string,
  bytes: Uint8Array
): Promise<void> {
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: bytes,
      ContentType: "audio/webm",
    })
  );
}

export async function deleteObject(key: string): Promise<void> {
  await deleteObjects([key]);
}

async function deleteObjects(keysToDelete: string[]): Promise<void> {
  if (keysToDelete.length === 0) {
    return;
  }

  const response = await s3.send(
    new DeleteObjectsCommand({
      Bucket: bucket,
      Delete: {
        Objects: keysToDelete.map((Key) => ({ Key })),
        Quiet: true,
      },
    })
  );

  if (response.Errors && response.Errors.length > 0) {
    const keys = response.Errors.map((error) => error.Key).filter(Boolean);
    throw new Error(
      `Failed to delete S3 objects${keys.length ? `: ${keys.join(", ")}` : ""}`
    );
  }
}

export async function deleteSessionObjects(sessionId: string): Promise<number> {
  const prefix = sessionPrefix(sessionId);
  let continuationToken: string | undefined;
  let deletedObjects = 0;

  do {
    const response = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      })
    );

    const keysToDelete = (response.Contents ?? [])
      .map((object) => object.Key)
      .filter((key): key is string => Boolean(key));

    await deleteObjects(keysToDelete);
    deletedObjects += keysToDelete.length;

    continuationToken = response.IsTruncated
      ? response.NextContinuationToken
      : undefined;
  } while (continuationToken);

  return deletedObjects;
}

export async function deleteTrackChunks(
  sessionId: string,
  trackId: string
): Promise<void> {
  await deleteTrackSegmentChunksWithLabel(
    sessionId,
    trackId,
    trackId,
    "Failed to delete track chunks:"
  );
}

export async function deleteTrackSegmentChunks(
  sessionId: string,
  trackId: string,
  segmentId: string
): Promise<void> {
  await deleteTrackSegmentChunksWithLabel(
    sessionId,
    trackId,
    segmentId,
    "Failed to delete track segment chunks:"
  );
}

async function deleteTrackSegmentChunksWithLabel(
  sessionId: string,
  trackId: string,
  segmentId: string,
  errorLabel: string
): Promise<void> {
  try {
    const prefix = trackSegmentPrefix(sessionId, trackId, segmentId);
    const finalKey = trackSegmentRecordingKey(sessionId, trackId, segmentId);
    const chunkKeyPattern = /^\d+\.webm$/;
    let continuationToken: string | undefined;

    do {
      const response = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        })
      );

      const keysToDelete = (response.Contents ?? [])
        .map((object) => object.Key)
        .filter((key): key is string => Boolean(key))
        .filter(
          (key) =>
            key !== finalKey && chunkKeyPattern.test(key.slice(prefix.length))
        );

      await deleteObjects(keysToDelete);

      continuationToken = response.IsTruncated
        ? response.NextContinuationToken
        : undefined;
    } while (continuationToken);
  } catch (error) {
    console.error(errorLabel, error);
  }
}
