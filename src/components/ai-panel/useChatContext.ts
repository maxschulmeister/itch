import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { readNote } from "../../services/notes";
import { documentMarkdown, selectionMarkdown } from "../editor/AiAssist";
import type { ChatContext } from "./chatModelAdapter";
import type { ChatNote } from "./chatPrompt";

/** A note that the panel can attach to a chat turn. */
export interface PanelNote {
  id: string;
  title: string;
  /**
   * The file path, for a file outside the notes folder (empty for an unsaved
   * file or a connection document). Else the id with `.md`.
   */
  path?: string;
  /** Where a document outside the notes folder lives, for example "Outline". */
  source?: string;
}

/**
 * True for a document outside the notes folder: a file window or a
 * connection document. It is only in its editor, and the AI tools cannot
 * change it.
 */
export const isOutsideNotesFolder = (note: PanelNote) => note.path !== undefined;

export interface ChatContextState {
  /** The open note. It follows the editor. */
  activeNote: PanelNote | null;
  includeActiveNote: boolean;
  setIncludeActiveNote: (include: boolean) => void;
  mentions: PanelNote[];
  addMention: (note: PanelNote) => void;
  removeMention: (id: string) => void;
  /** Mentioned folders, relative to the notes folder. Only their paths are sent. */
  folders: string[];
  addFolder: (folder: string) => void;
  removeFolder: (folder: string) => void;
  /** True while the editor has a selection. */
  hasSelection: boolean;
  dismissSelection: () => void;
  /** Reads the context of a turn when the turn starts. */
  read: () => Promise<ChatContext>;
}

const LABEL_MAX_CHARS = 60;



/** The file of a note in the notes folder: its id with `.md`. */
const notePath = (id: string) => `${id}.md`;

/**
 * The context badges of the chat panel: the open note, the editor
 * selection and the notes and folders that the user mentions with `[[`. Returns the
 * state and the selection label (null when there is none, or the user
 * removed it). The label changes often, so it is not part of the state.
 */
export function useChatContext(
  editor: TiptapEditor | null,
  activeNote: PanelNote | null,
): [ChatContextState, string | null] {
  const [includeActiveNote, setIncludeActiveNote] = useState(true);
  const [mentions, setMentions] = useState<PanelNote[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [selection, setSelection] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const selectionLabel = dismissed ? null : selection;

  useEffect(() => {
    if (!editor) {
      setSelection(null);
      return;
    }
    const update = () => {
      const { from, to, empty } = editor.state.selection;
      // Read only the start: the label is short.
      const end = Math.min(to, from + LABEL_MAX_CHARS * 4);
      const text = editor.state.doc.textBetween(from, end, " ").trim();
      // A selection without text: an image or a rule.
      setSelection(empty ? null : text ? `“${text.slice(0, LABEL_MAX_CHARS)}”` : "Selected item");
      setDismissed(false);
    };
    update();
    editor.on("selectionUpdate", update);
    return () => {
      editor.off("selectionUpdate", update);
    };
  }, [editor]);

  const addMention = useCallback((note: PanelNote) => {
    setMentions((list) => (list.some((n) => n.id === note.id) ? list : [...list, note]));
  }, []);
  const removeMention = useCallback((id: string) => {
    setMentions((list) => list.filter((note) => note.id !== id));
  }, []);
  const addFolder = useCallback((folder: string) => {
    setFolders((list) => (list.includes(folder) ? list : [...list, folder]));
  }, []);
  const removeFolder = useCallback((folder: string) => {
    setFolders((list) => list.filter((f) => f !== folder));
  }, []);
  const dismissSelection = useCallback(() => setDismissed(true), []);

  // `read` runs outside React, so it reads the newest state from a ref.
  const stateRef = useRef({ editor, activeNote, includeActiveNote, mentions, folders, selectionLabel });
  stateRef.current = { editor, activeNote, includeActiveNote, mentions, folders, selectionLabel };

  const read = useCallback(async (): Promise<ChatContext> => {
    const state = stateRef.current;
    const editorReady = state.editor && !state.editor.isDestroyed ? state.editor : null;
    const note = state.includeActiveNote ? state.activeNote : null;
    const notes: ChatNote[] = [];
    // A file outside the notes folder is only in its editor.
    if (note && (editorReady || !isOutsideNotesFolder(note))) {
      notes.push({
        title: note.title,
        path: note.path ?? notePath(note.id),
        source: note.source,
        content: editorReady
          ? documentMarkdown(editorReady)
          : (await readNote(note.id)).content,
      });
    }
    const mentions = state.mentions.filter((mention) => mention.id !== note?.id);
    // A mentioned note can be renamed or deleted after the mention.
    const contents = await Promise.all(
      mentions.map((mention) =>
        readNote(mention.id).then(
          (read) => read.content,
          () => null,
        ),
      ),
    );
    mentions.forEach((mention, i) => {
      const content = contents[i];
      if (content === null) {
        setMentions((list) => list.filter((n) => n.id !== mention.id));
        toast.error(`“${mention.title}” is no longer in the notes folder.`);
      } else {
        notes.push({ title: mention.title, path: notePath(mention.id), content });
      }
    });
    const range = editorReady?.state.selection;
    const selection =
      editorReady && range && !range.empty && state.selectionLabel
        ? selectionMarkdown(editorReady, range)
        : null;
    return {
      notes,
      folders: state.folders,
      ...(selection
        ? { selection: { title: state.activeNote?.title ?? "", text: selection } }
        : {}),
    };
  }, []);

  const hasSelection = selection !== null;
  const state = useMemo(
    () => ({
      activeNote,
      includeActiveNote,
      setIncludeActiveNote,
      mentions,
      addMention,
      removeMention,
      folders,
      addFolder,
      removeFolder,
      hasSelection,
      dismissSelection,
      read,
    }),
    [
      activeNote,
      includeActiveNote,
      mentions,
      addMention,
      removeMention,
      folders,
      addFolder,
      removeFolder,
      hasSelection,
      dismissSelection,
      read,
    ],
  );
  return [state, selectionLabel];
}
