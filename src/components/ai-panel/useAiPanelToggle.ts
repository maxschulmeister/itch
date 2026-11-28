import { useCallback, useRef, useState } from "react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { restoreAiPanelWidth } from "./PanelResizeHandle";

const OPEN_KEY = "itch.aiPanel.open";

/**
 * The open state of the AI panel. The panel mounts when it first opens,
 * then stays mounted while hidden, so a running answer continues.
 * `remember`: the next start opens the panel as the user left it.
 */
export function useAiPanelToggle({
  remember,
  focusMode,
  editor,
}: {
  remember: boolean;
  focusMode: boolean;
  editor: TiptapEditor | null;
}) {
  const [open, setOpen] = useState(() => {
    restoreAiPanelWidth();
    return remember && localStorage.getItem(OPEN_KEY) === "true";
  });
  const [mounted, setMounted] = useState(open);
  // The toggle reads the newest values, so that it stays the same function.
  const stateRef = useRef({ open, focusMode, editor });
  stateRef.current = { open, focusMode, editor };

  const toggle = useCallback(() => {
    const state = stateRef.current;
    // Focus mode hides the panel: a toggle there would show no change.
    if (state.focusMode) return;
    const next = !state.open;
    if (remember) localStorage.setItem(OPEN_KEY, String(next));
    setOpen(next);
    if (next) {
      setMounted(true);
      // After the panel shows: focus its message field.
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>("[data-ai-panel] textarea")?.focus(),
      );
    } else {
      state.editor?.commands.focus();
    }
  }, [remember]);

  return { open, mounted, toggle };
}
