"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { IcoVolume, IcoVolumeOff } from "@/components/ui/Icon";
import {
  DEFAULT_PARTICIPANT_VOLUME,
  effectiveVolume,
  toggleMuted,
  type ParticipantVolume,
} from "@/lib/participant-volume";

const EDGE_GAP_PX = 12;

interface ParticipantVolumeControlProps {
  name: string;
  value: ParticipantVolume;
  onChange: (value: ParticipantVolume) => void;
  /** The person's chip or name; clicking it opens the slider. */
  children: ReactNode;
}

export function ParticipantVolumeControl({
  name,
  value,
  onChange,
  children,
}: ParticipantVolumeControlProps) {
  const [open, setOpen] = useState(false);
  const [shiftX, setShiftX] = useState(0);
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const popupId = useId();
  const heard = effectiveVolume(value);
  const silent = heard === 0;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // Centred on the name, then nudged so it never leaves the window.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const root = rootRef.current?.getBoundingClientRect();
      const width = popupRef.current?.offsetWidth ?? 0;
      if (!root) return;
      const left = root.left + root.width / 2 - width / 2;
      const maxLeft = window.innerWidth - width - EDGE_GAP_PX;
      setShiftX(Math.max(EDGE_GAP_PX, Math.min(left, maxLeft)) - left);
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  return (
    <span ref={rootRef} className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls={open ? popupId : undefined}
        title={`Change how loud you hear ${name}`}
        className="flex items-center gap-2 rounded-full hover:brightness-125 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        {children}
        {heard !== 100 && (
          <span
            data-testid="volume-mark"
            className="flex items-center gap-1 font-mono text-[10px] text-text-2"
          >
            {silent ? (
              <>
                <IcoVolumeOff size={13} />
                <span className="sr-only">Muted for you</span>
              </>
            ) : (
              `${heard}%`
            )}
          </span>
        )}
      </button>
      {open && (
        <div
          ref={popupRef}
          id={popupId}
          role="group"
          aria-label={`Listening volume for ${name}`}
          className="absolute bottom-full left-1/2 z-40 mb-2.5 w-64 rounded-[14px] border px-3.5 py-3 shadow-2xl backdrop-blur-[8px]"
          style={{
            background: "rgba(34,26,69,0.95)",
            borderColor: "var(--border-hi)",
            transform: `translateX(calc(-50% + ${shiftX}px))`,
          }}
        >
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => onChange(toggleMuted(value))}
              aria-label={`${silent ? "Unmute" : "Mute"} ${name} for you`}
              className="flex-shrink-0 text-text-2 hover:text-text"
              style={silent ? { color: "var(--accent)" } : undefined}
            >
              {silent ? <IcoVolumeOff size={17} /> : <IcoVolume size={17} />}
            </button>
            <input
              type="range"
              min={0}
              max={100}
              value={heard}
              onChange={(e) =>
                onChange({ volume: Number(e.target.value), muted: false })
              }
              onDoubleClick={() => onChange(DEFAULT_PARTICIPANT_VOLUME)}
              aria-label={`Volume for ${name}`}
              title="Double-click to reset"
              className="volume-slider min-w-0 flex-1"
              style={{
                background: `linear-gradient(90deg,#ff4d7d,#ffb347) 0 / ${heard}% 100% no-repeat, #120e26`,
              }}
            />
            <span className="w-9 flex-shrink-0 text-right font-mono text-[11px] text-text">
              {heard}%
            </span>
          </div>
          <p className="mt-2 text-[11px] leading-4 text-text-2">
            Only changes what you hear
          </p>
          <p className="text-[11px] leading-4 text-text-3">
            Wear headphones to avoid feedback
          </p>
        </div>
      )}
    </span>
  );
}
