import type { OriginOptions } from "./contracts";
import { normalizeOrigin, parseAbsoluteUrl } from "./origin";

export type GuestInvite = { origin: string; token: string };

/**
 * Current server links are /join/<signed-token>, not a session-id query URL.
 * The session id is trusted only after accept-invite and the guest /me check.
 */
export function parseInviteUrl(
  value: string,
  configuredOrigin: string,
  options: OriginOptions = {},
): GuestInvite {
  const origin = normalizeOrigin(configuredOrigin, options);
  const url = parseAbsoluteUrl(value);
  if (url.origin !== origin) throw new Error("Invite belongs to a different API origin");
  const match = /^\/join\/([^/]+)$/.exec(url.pathname);
  if (!match || url.search || url.hash) throw new Error("Expected a Cozytrack /join/<token> invite");
  let token: string;
  try {
    token = decodeURIComponent(match[1]);
  } catch {
    throw new Error("Invalid invite token encoding");
  }
  if (!token || /[\s/\\?#\u0000-\u001f\u007f]/.test(token)) {
    throw new Error("Invalid invite token");
  }
  return { origin, token };
}
