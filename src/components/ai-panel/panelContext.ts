import { createContext, useContext } from "react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import type { ChatContextState } from "./useChatContext";
import type { FileRestore } from "./useFileRestore";
import type { ChatModel } from "./useChatModel";

export interface PanelContextValue {
  /** The editor of the open note. Null without an open note. */
  editor: TiptapEditor | null;
  chatModel: ChatModel;
  context: ChatContextState;
  restore: FileRestore;
}

export const PanelContext = createContext<PanelContextValue | null>(null);

/**
 * A short label of the editor selection, unless the user removed it. It is
 * apart from `PanelContext`, because it changes on each selection change.
 */
export const SelectionLabelContext = createContext<string | null>(null);

export function usePanel(): PanelContextValue {
  const value = useContext(PanelContext);
  if (!value) throw new Error("usePanel must be used inside the AI panel");
  return value;
}
