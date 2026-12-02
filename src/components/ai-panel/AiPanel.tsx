import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { toast } from "sonner";
import {
  AssistantRuntimeProvider,
  ThreadListItemPrimitive,
  ThreadListPrimitive,
  useAuiEvent,
  useAuiState,
  useLocalRuntime,
  useRemoteThreadListRuntime,
} from "@assistant-ui/react";
import { cn } from "../../lib/utils";
import { useNotesActions } from "../../context/NotesContext";
import { createCheckpoint } from "../../services/checkpoints";
import { chatStore, type ChatStore } from "../../services/aiChats";
import { ArrowLeftIcon, ListIcon, PlusIcon, TrashIcon, XIcon } from "../icons";
import { createChatAdapter, type ChatDocument } from "./chatModelAdapter";
import { documentMarkdown, replaceDocument } from "../editor/AiAssist";
import { createChatListAdapter } from "./chatThreadList";
import { ChatThread } from "./ChatThread";
import { PanelIconButton } from "./PanelIconButton";
import { PanelResizeHandle } from "./PanelResizeHandle";
import { PanelContext, SelectionLabelContext, type PanelScope } from "./panelContext";
import { useChatContext, type PanelNote } from "./useChatContext";
import { useChatModel } from "./useChatModel";
import { useFileRestore } from "./useFileRestore";

export interface AiPanelProps {
  /** The editor of the open note. Null without an open note. */
  editor: TiptapEditor | null;
  activeNote: PanelNote | null;
  notesFolder: string | null;
  /** The panel stays mounted while hidden, so a running answer continues. */
  hidden: boolean;
  onClose: () => void;
}

/** The AI chat panel on the right side of the editor. */
export const AiPanel = memo(function AiPanel({
  editor,
  activeNote,
  notesFolder,
  hidden,
  onClose,
}: AiPanelProps) {
  return (
    <PanelFrame hidden={hidden}>
      {notesFolder ? (
        <FolderChatPanel
          key={notesFolder}
          folder={notesFolder}
          editor={editor}
          activeNote={activeNote}
          onClose={onClose}
        />
      ) : (
        <LibraryChatPanel editor={editor} activeNote={activeNote} onClose={onClose} />
      )}
    </PanelFrame>
  );
});

/**
 * The AI chat panel of a file window: chats about its file, saved per file
 * path, without tools. Changes reach the file only through the editor.
 */
export const FileAiPanel = memo(function FileAiPanel({
  filePath,
  editor,
  file,
  hidden,
  onClose,
  registerChatBusy,
}: {
  /** The path of the file, also of an untitled file. Its chats go by it. */
  filePath: string;
  /**
   * Gives the window a check whether an answer runs. Returns the undo.
   * Saving an untitled file moves its chats: it waits for the answer.
   */
  registerChatBusy: (isBusy: () => boolean) => () => void;
  editor: TiptapEditor | null;
  /** The file as the chat sees it, once the editor shows it. */
  file: PanelNote | null;
  hidden: boolean;
  onClose: () => void;
}) {
  // The store reads the newest path: saving an untitled file changes it.
  const pathRef = useRef(filePath);
  pathRef.current = filePath;
  const [store] = useState(() => chatStore(() => pathRef.current));
  // The answers edit the file in its editor, never on disk.
  const editorRef = useRef(editor);
  editorRef.current = editor;
  const [document] = useState<ChatDocument>(() => ({
    read() {
      const current = editorRef.current;
      // Not in the Markdown source view: the editor is not on the page then.
      return current && !current.isDestroyed && current.isEditable && current.view.dom.isConnected
        ? documentMarkdown(current)
        : null;
    },
    replace(markdown) {
      const current = editorRef.current;
      if (current && !current.isDestroyed) replaceDocument(current, markdown);
    },
  }));
  const { chatModel, context, selectionLabel, adapter, runtime } = useChatSetup(editor, file, {
    storeKey: "file-window",
    store,
    tools: false,
    document,
  });
  useEffect(() => registerChatBusy(adapter.isRunning), [registerChatBusy, adapter]);
  const value = useMemo(
    () => ({ scope: "file" as const, editor, chatModel, context, restore: null }),
    [editor, chatModel, context],
  );

  return (
    <PanelFrame hidden={hidden}>
      <AssistantRuntimeProvider runtime={runtime}>
        <PanelContext.Provider value={value}>
          <SelectionLabelContext.Provider value={selectionLabel}>
            <PanelBody scope="file" onClose={onClose} />
          </SelectionLabelContext.Provider>
        </PanelContext.Provider>
      </AssistantRuntimeProvider>
    </PanelFrame>
  );
});

function PanelFrame({ hidden, children }: { hidden: boolean; children: React.ReactNode }) {
  return (
    <aside
      data-ai-panel
      aria-label="AI chat"
      className={cn(
        "relative h-full shrink-0 flex-col bg-bg border-l border-border",
        hidden ? "hidden" : "flex",
      )}
      style={{ width: "var(--ai-panel-width)" }}
    >
      <PanelResizeHandle />
      {children}
    </aside>
  );
}

/**
 * The chats of the notes folder, or of the library without a notes folder:
 * the backend chooses by the open notes folder.
 */
const FOLDER_CHATS = chatStore();

/**
 * The model choice, the context badges and the chat runtime of a panel,
 * with the chats in `store` (stable).
 */
function useChatSetup(
  editor: TiptapEditor | null,
  activeNote: PanelNote | null,
  options: {
    storeKey: string;
    store: ChatStore;
    beforeTurn?: () => Promise<string | null>;
    tools?: boolean;
    document?: ChatDocument;
  },
) {
  const chatModel = useChatModel();
  const [context, selectionLabel] = useChatContext(editor, activeNote);

  // The adapter runs outside React: it reads the newest choice from a ref,
  // after the settings are loaded.
  const settingsRef = useRef(chatModel);
  settingsRef.current = chatModel;
  const [settingsLoaded] = useState(() => {
    let resolve!: () => void;
    return { promise: new Promise<void>((r) => (resolve = r)), resolve };
  });
  useEffect(() => {
    if (chatModel.ready) settingsLoaded.resolve();
  }, [chatModel.ready, settingsLoaded]);
  const { read } = context;
  const { storeKey, store, beforeTurn, tools, document } = options;
  const adapter = useMemo(
    () =>
      createChatAdapter({
        getSettings: () => settingsLoaded.promise.then(() => settingsRef.current),
        readContext: read,
        beforeTurn,
        tools,
        document,
      }),
    [read, settingsLoaded, beforeTurn, tools, document],
  );
  useEffect(() => () => adapter.closeAll(), [adapter]);

  const listAdapter = useMemo(
    () => createChatListAdapter(storeKey, store, adapter.close),
    [storeKey, store, adapter],
  );
  const runtimeHook = useCallback(() => useLocalRuntime(adapter), [adapter]);
  const runtime = useRemoteThreadListRuntime({ runtimeHook, adapter: listAdapter });
  return { chatModel, context, selectionLabel, adapter, runtime };
}

function FolderChatPanel({
  folder,
  editor,
  activeNote,
  onClose,
}: {
  folder: string;
  editor: TiptapEditor | null;
  activeNote: PanelNote | null;
  onClose: () => void;
}) {
  const { savePendingEdits } = useNotesActions();
  // Before each turn: save the open note, then a checkpoint of the folder.
  const beforeTurn = useCallback(async () => {
    await savePendingEdits();
    return createCheckpoint().catch((error) => {
      toast.error(`Could not save a checkpoint: ${error}`);
      return null;
    });
  }, [savePendingEdits]);
  const { chatModel, context, selectionLabel, runtime } = useChatSetup(editor, activeNote, {
    storeKey: folder,
    store: FOLDER_CHATS,
    beforeTurn,
  });

  const isRunning = useCallback(() => runtime.thread.getState().isRunning, [runtime]);
  const { restore, dialog: restoreDialog } = useFileRestore(activeNote?.id ?? null, isRunning);
  const value = useMemo(
    () => ({ scope: "folder" as const, editor, chatModel, context, restore }),
    [editor, chatModel, context, restore],
  );

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <PanelContext.Provider value={value}>
        <SelectionLabelContext.Provider value={selectionLabel}>
          <PanelBody scope="folder" onClose={onClose} />
          {restoreDialog}
        </SelectionLabelContext.Provider>
      </PanelContext.Provider>
    </AssistantRuntimeProvider>
  );
}

/**
 * The chats of a library without a notes folder, about its connection
 * documents. No tools and no checkpoints: they need a notes folder.
 */
function LibraryChatPanel({
  editor,
  activeNote,
  onClose,
}: {
  editor: TiptapEditor | null;
  activeNote: PanelNote | null;
  onClose: () => void;
}) {
  const { chatModel, context, selectionLabel, runtime } = useChatSetup(editor, activeNote, {
    storeKey: "library",
    store: FOLDER_CHATS,
    tools: false,
  });
  const value = useMemo(
    () => ({ scope: "library" as const, editor, chatModel, context, restore: null }),
    [editor, chatModel, context],
  );

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <PanelContext.Provider value={value}>
        <SelectionLabelContext.Provider value={selectionLabel}>
          <PanelBody scope="library" onClose={onClose} />
        </SelectionLabelContext.Provider>
      </PanelContext.Provider>
    </AssistantRuntimeProvider>
  );
}

function PanelHeader({
  title,
  onClose,
  children,
}: {
  title?: string;
  onClose: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div data-tauri-drag-region className="h-11 shrink-0 flex items-center gap-1 px-2 border-b border-border">
      {children}
      <h2 className="flex-1 min-w-0 truncate px-1 text-sm font-medium text-text">
        {title ?? "AI chat"}
      </h2>
      <PanelIconButton label="Close AI chat" onClick={onClose}>
        <XIcon className="w-4 h-4" />
      </PanelIconButton>
    </div>
  );
}

/** Memoized: the selection label changes often and only the badges show it. */
const PanelBody = memo(function PanelBody({
  scope,
  onClose,
}: {
  scope: PanelScope;
  onClose: () => void;
}) {
  const [showHistory, setShowHistory] = useState(false);
  const title = useAuiState((s) => s.threadListItem.title);
  useAuiEvent("thread.historyWriteError", () => toast.error("Could not save the chat."));

  return (
    <>
      <PanelHeader
        title={showHistory ? "Chats" : title || "New chat"}
        onClose={onClose}
      >
        <PanelIconButton
          label={showHistory ? "Back to the chat" : "Show chats"}
          onClick={() => setShowHistory((show) => !show)}
        >
          {showHistory ? (
            <ArrowLeftIcon className="w-4 h-4" />
          ) : (
            <ListIcon className="w-4 h-4" />
          )}
        </PanelIconButton>
        <ThreadListPrimitive.New asChild onClick={() => setShowHistory(false)}>
          <PanelIconButton label="New chat">
            <PlusIcon className="w-4 h-4" />
          </PanelIconButton>
        </ThreadListPrimitive.New>
      </PanelHeader>
      {showHistory ? (
        <ChatHistory onOpen={() => setShowHistory(false)} />
      ) : (
        <ChatThread scope={scope} />
      )}
    </>
  );
});

/** All chats of the panel, the chat with the newest message first. */
function ChatHistory({ onOpen }: { onOpen: () => void }) {
  const empty = useAuiState((s) => !s.threads.isLoading && s.threads.threadIds.length === 0);
  if (empty) return <p className="p-4 text-sm text-text-muted">No chats yet.</p>;
  return (
    <ThreadListPrimitive.Root className="flex-1 min-h-0 overflow-y-auto p-2 flex flex-col gap-0.5">
      <ThreadListPrimitive.Items>
        {() => (
          <ThreadListItemPrimitive.Root
            className={cn(
              "group flex items-center gap-1 rounded-md pr-1 text-sm text-text-muted",
              "hover:bg-bg-muted hover:text-text data-active:bg-bg-muted data-active:text-text",
            )}
          >
            <ThreadListItemPrimitive.Trigger
              onClick={onOpen}
              className="flex-1 min-w-0 truncate text-left px-2 py-1.5 cursor-pointer"
            >
              <ThreadListItemPrimitive.Title fallback="New chat" />
            </ThreadListItemPrimitive.Trigger>
            <ThreadListItemPrimitive.Delete asChild>
              <PanelIconButton
                label="Delete chat"
                className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
              >
                <TrashIcon className="w-3.5 h-3.5" />
              </PanelIconButton>
            </ThreadListItemPrimitive.Delete>
          </ThreadListItemPrimitive.Root>
        )}
      </ThreadListPrimitive.Items>
    </ThreadListPrimitive.Root>
  );
}
