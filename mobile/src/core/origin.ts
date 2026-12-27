import type { OriginOptions } from "./contracts";

const DEVELOPMENT_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "10.0.2.2",
  "10.0.3.2",
]);

export function parseAbsoluteUrl(value: string): URL {
  if (typeof value !== "string" || value !== value.trim() || /[\u0000-\u0020\\]/.test(value)) {
    throw new Error("An absolute URL without whitespace or backslashes is required");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("An absolute URL is required");
  }
  if (!/^https?:\/\//.test(value) || url.username || url.password) {
    throw new Error("Only HTTP(S) URLs without embedded credentials are supported");
  }
  return url;
}

export function assertSecureUrl(url: URL, options: OriginOptions = {}): void {
  if (url.protocol === "https:") return;
  if (
    url.protocol === "http:" &&
    options.allowInsecureDevelopment === true &&
    DEVELOPMENT_HOSTS.has(url.hostname)
  ) return;
  throw new Error("HTTPS is required (only explicit local/emulator development may use HTTP)");
}

export function normalizeOrigin(value: string, options: OriginOptions = {}): string {
  const url = parseAbsoluteUrl(value);
  assertSecureUrl(url, options);
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Configure an API origin, not a path, query, or fragment");
  }
  return url.origin;
}

export function assertRecordingOrigin(origin: string, configuredOrigin: string): void {
  // Manifests must carry the canonical origin, not an arbitrary base URL.
  if (origin !== configuredOrigin) {
    throw new Error("Recording belongs to a different API origin");
  }
}
