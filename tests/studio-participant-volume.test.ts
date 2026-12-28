// First, so its LiveKit mock is registered before the import below.
import { renderGuestStudioPage, renderHostStudioPage } from "./helpers/studio-page";
import { act, fireEvent } from "@testing-library/react";
import * as livekit from "@livekit/components-react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The harness returns one stable, mutable list from this mocked hook.
const { useRemoteParticipants: mockedRemoteParticipants } = livekit;
const remotes = mockedRemoteParticipants() as unknown as unknown[];

afterEach(() => {
  remotes.length = 0;
});

describe.each([
  { view: "host", renderPage: renderHostStudioPage, sessionId: "session-host" },
  { view: "guest", renderPage: renderGuestStudioPage, sessionId: "session-guest" },
])("StudioPage listening volume ($view)", ({ view, renderPage, sessionId }) => {
  it("offers a volume control for remote people only and saves it", async () => {
    remotes.push({ identity: "p-maya", name: "Maya", metadata: undefined });
    const studio = renderPage();
    await studio.join();
    vi.mocked(localStorage.setItem).mockClear();

    const self = view === "host" ? "Pasha" : "Guest Alice";
    expect(studio.screen.queryByRole("button", { name: new RegExp(self) })).toBeNull();

    act(() => {
      fireEvent.click(studio.screen.getByRole("button", { name: /Maya/ }));
    });
    act(() => {
      fireEvent.change(
        studio.screen.getByRole("slider", { name: "Volume for Maya" }),
        { target: { value: "35" } },
      );
    });

    expect(studio.screen.getByTestId("volume-mark").textContent).toBe("35%");
    const [key, value] = vi.mocked(localStorage.setItem).mock.lastCall!;
    expect(key).toContain(sessionId);
    expect(JSON.parse(value)).toEqual({ "p-maya": { volume: 35, muted: false } });
  });

  it("starts from the level saved before a refresh", async () => {
    remotes.push({ identity: "p-maya", name: "Maya", metadata: undefined });
    vi.mocked(localStorage.getItem).mockImplementation((key) =>
      key.includes(sessionId) ? '{"p-maya":{"volume":35,"muted":true}}' : null,
    );
    const studio = renderPage();
    await studio.join();

    expect(studio.screen.getByTestId("volume-mark").textContent).toBe("Muted for you");
  });
});
