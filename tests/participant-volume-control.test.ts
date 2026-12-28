import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ParticipantVolumeControl } from "@/components/ParticipantVolumeControl";
import type { ParticipantVolume } from "@/lib/participant-volume";

afterEach(cleanup);

function renderControl(initial: ParticipantVolume = { volume: 100, muted: false }) {
  const onChange = vi.fn();
  function Host() {
    const [value, setValue] = React.useState(initial);
    return React.createElement(
      "div",
      null,
      React.createElement(ParticipantVolumeControl, {
        name: "Maya",
        value,
        onChange: (next: ParticipantVolume) => {
          onChange(next);
          setValue(next);
        },
      } as React.ComponentProps<typeof ParticipantVolumeControl>, React.createElement("span", null, "Maya")),
      React.createElement("button", null, "elsewhere"),
    );
  }
  render(React.createElement(Host));
  const trigger = screen.getByRole("button", { name: /Maya/ });
  return { onChange, trigger, open: () => fireEvent.click(trigger) };
}

const slider = () =>
  screen.getByRole("slider", { name: "Volume for Maya" }) as HTMLInputElement;

describe("ParticipantVolumeControl", () => {
  it("opens a 0-100% slider that says what it affects", () => {
    const { open, trigger } = renderControl();
    expect(screen.queryByRole("slider")).toBeNull();

    open();

    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect([slider().min, slider().max, slider().value]).toEqual(["0", "100", "100"]);
    expect(screen.getByText("Only changes what you hear")).toBeTruthy();
    expect(screen.getByText(/headphones/i)).toBeTruthy();
  });

  it("changes the level and resets on double-click", () => {
    const { open, onChange } = renderControl();
    open();

    fireEvent.change(slider(), { target: { value: "35" } });
    expect(onChange).toHaveBeenLastCalledWith({ volume: 35, muted: false });

    fireEvent.doubleClick(slider());
    expect(onChange).toHaveBeenLastCalledWith({ volume: 100, muted: false });
  });

  it("mutes for this listener and restores the previous level", () => {
    const { open, onChange } = renderControl({ volume: 35, muted: false });
    open();

    fireEvent.click(screen.getByRole("button", { name: "Mute Maya for you" }));
    expect(onChange).toHaveBeenLastCalledWith({ volume: 35, muted: true });
    expect(slider().value).toBe("0");

    fireEvent.click(screen.getByRole("button", { name: "Unmute Maya for you" }));
    expect(onChange).toHaveBeenLastCalledWith({ volume: 35, muted: false });
  });

  it("unmutes when the slider is moved", () => {
    const { open, onChange } = renderControl({ volume: 35, muted: true });
    open();

    fireEvent.change(slider(), { target: { value: "20" } });
    expect(onChange).toHaveBeenLastCalledWith({ volume: 20, muted: false });
  });

  it("marks anyone who is not at 100%, even with the popup closed", () => {
    renderControl();
    expect(screen.queryByTestId("volume-mark")).toBeNull();
    cleanup();

    renderControl({ volume: 35, muted: false });
    expect(screen.getByTestId("volume-mark").textContent).toBe("35%");
    cleanup();

    renderControl({ volume: 35, muted: true });
    expect(screen.getByTestId("volume-mark").textContent).toBe("Muted for you");
  });

  it("closes on Escape and on a press outside", () => {
    const { open, trigger } = renderControl();
    open();
    fireEvent.keyDown(slider(), { key: "Escape" });
    expect(screen.queryByRole("slider")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    open();
    fireEvent.pointerDown(slider());
    expect(screen.queryByRole("slider")).toBeTruthy();
    fireEvent.pointerDown(screen.getByText("elsewhere"));
    expect(screen.queryByRole("slider")).toBeNull();
  });
});
