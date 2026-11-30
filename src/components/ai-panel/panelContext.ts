import { createContext, useContext } from "react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import type { ChatContextState } from "./useChatContext";
import type { FileRestore } from "./useFileRestore";
import type { ChatModel } from "./useChatModel";

/**
 * `folder`: the notes folder, with its chats, checkpoints, tools and
 * mentions. `file`: a file window, with the chats about its file.
 * `library`: a library without a notes folder (connection documents only),
 * with its chats, without tools.
 */
export type PanelScope = "folder" | "file" | "library";

export interface PanelContextValue {
  scope: PanelScope;
  /** The editor of the open note or file. Null without one. */
  editor: TiptapEditor | null;
  chatModel: ChatModel;
  context: ChatContextState;
  /** Null without checkpoints, as in a file window. */
  restore: FileRestore | null;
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
