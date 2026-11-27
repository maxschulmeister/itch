import { useCallback, useRef, useState } from "react";
import { cn } from "../../lib/utils";

const WIDTH_KEY = "itch.aiPanel.width";
const AI_PANEL_DEFAULT_PX = 380;
const MIN_PX = 280;
const MAX_PX = 800;
const KEY_STEP_PX = 16;

const clamp = (px: number) => Math.round(Math.min(MAX_PX, Math.max(MIN_PX, px)));

function applyWidth(px: number) {
  document.documentElement.style.setProperty("--ai-panel-width", `${px}px`);
}

/** Sets the saved panel width. Call once before the panel shows. */
export function restoreAiPanelWidth() {
  const saved = Number(localStorage.getItem(WIDTH_KEY));
  applyWidth(saved ? clamp(saved) : AI_PANEL_DEFAULT_PX);
}

function saveWidth(px: number) {
  applyWidth(px);
  localStorage.setItem(WIDTH_KEY, String(px));
}

/** The current panel width, from the CSS variable. */
function currentWidth(): number {
  const value = document.documentElement.style.getPropertyValue("--ai-panel-width");
  return parseInt(value, 10) || AI_PANEL_DEFAULT_PX;
}

/**
 * Drag handle on the left edge of the AI panel. Arrow keys resize it, a
 * double-click restores the default width.
 */
export function PanelResizeHandle() {
  const [width, setWidth] = useState(currentWidth);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);

  const resize = useCallback((px: number, save: boolean) => {
    if (save) saveWidth(px);
    else applyWidth(px);
    setWidth(px);
  }, []);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startWidth: currentWidth() };
    setDragging(true);
  }, []);

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!drag.current) return;
      resize(clamp(drag.current.startWidth + drag.current.startX - e.clientX), false);
    },
    [resize],
  );

  /** Saves the new width, or restores the start width when the drag was cancelled. */
  const endDrag = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
      if (!drag.current) return;
      const { startWidth } = drag.current;
      drag.current = null;
      setDragging(false);
      // A cancelled pointer has no capture anymore.
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      resize(cancelled ? startWidth : currentWidth(), true);
    },
    [resize],
  );

  const onKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const step = e.key === "ArrowLeft" ? KEY_STEP_PX : e.key === "ArrowRight" ? -KEY_STEP_PX : 0;
      if (!step) return;
      e.preventDefault();
      resize(clamp(currentWidth() + step), true);
    },
    [resize],
  );

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize AI chat"
      aria-valuenow={width}
      aria-valuemin={MIN_PX}
      aria-valuemax={MAX_PX}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endDrag(e, false)}
      onPointerCancel={(e) => endDrag(e, true)}
      onDoubleClick={() => resize(AI_PANEL_DEFAULT_PX, true)}
      onKeyDown={onKeyDown}
      className={cn(
        "absolute -left-1 top-0 bottom-0 z-10 w-2 cursor-col-resize outline-none",
        "after:absolute after:inset-y-0 after:left-[3px] after:w-0.5 after:transition-colors",
        dragging ? "after:bg-accent/40" : "hover:after:bg-accent/20 focus-visible:after:bg-accent/40",
      )}
    />
  );
}
