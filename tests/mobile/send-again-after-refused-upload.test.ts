// @vitest-environment node
import { expect, it } from "vitest";
import { SessionApiError } from "../../mobile/src/core/session-api";
import { retained, sending, uuid } from "./fixtures";

// Issue #232: a 409 from /complete says the studio has no usable copy, even
// though the upload itself went through. Confirming it again cannot help.
it("uploads the file again after the studio refused to confirm it", async () => {
  const h = sending([retained(1)]);
  h.sessionApi.completeRecording.mockRejectedValueOnce(
    new SessionApiError("Guest API request failed (409)", 409),
  );
  await expect(h.sender.send(uuid(1))).rejects.toThrow("HTTP 409");
  expect(h.recordings.get(uuid(1))).toMatchObject({ state: "failed", refused: true });

  await h.sender.send(uuid(1));

  expect(h.uploadFile).toHaveBeenCalledTimes(2);
  expect(h.recordings.size).toBe(0);
});

it("does not upload the file again when only the confirmation was lost", async () => {
  const h = sending([retained(1)]);
  h.sessionApi.completeRecording.mockRejectedValueOnce(new TypeError("Network request failed"));
  await expect(h.sender.send(uuid(1))).rejects.toThrow("Network request failed");

  await h.sender.send(uuid(1));

  expect(h.uploadFile).toHaveBeenCalledTimes(1);
  expect(h.recordings.size).toBe(0);
});
