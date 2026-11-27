import { useMemo } from "react";
import {
  useAui,
  type ExportedMessageRepositoryItem,
  type RemoteThreadListAdapter,
  type RuntimeAdapters,
  type ThreadHistoryAdapter,
  type ThreadMessage,
} from "@assistant-ui/react";
import { createAssistantStream } from "assistant-stream";
import {
  appendChatMessage,
  createChat,
  deleteChat,
  getChat,
  listChatMessages,
  listChats,
  renameChat,
  setChatArchived,
  setChatCustom,
  type StoredChat,
  type StoredMessageItem,
} from "../../services/aiChats";
import { messageText } from "./chatPrompt";

const TITLE_MAX_CHARS = 60;

/** A chat title from the first line of the first user message. */
export function chatTitle(messages: readonly ThreadMessage[]): string {
  const first = messages.find((message) => message.role === "user");
  const text = first && messageText(first).trim().split("\n")[0].trim();
  if (!text) return "New chat";
  return text.length > TITLE_MAX_CHARS
    ? `${text.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…`
    : text;
}

function metadata(chat: StoredChat) {
  return {
    status: chat.archived ? ("archived" as const) : ("regular" as const),
    remoteId: chat.id,
    title: chat.title,
    lastMessageAt: new Date(chat.updatedAt),
    custom: chat.custom,
  };
}

const ROLES = ["user", "assistant", "system"];

/**
 * A stored message as assistant-ui needs it, or null when the file has a
 * broken message. JSON has no `Date`.
 */
function toRepositoryItem(item: StoredMessageItem): ExportedMessageRepositoryItem | null {
  const { id, role, content, createdAt } = item.message;
  if (typeof id !== "string" || !ROLES.includes(role as string) || !Array.isArray(content)) {
    return null;
  }
  const date = new Date(createdAt as string);
  return {
    parentId: item.parentId,
    message: {
      ...(item.message as unknown as ThreadMessage),
      createdAt: Number.isNaN(date.getTime()) ? new Date(0) : date,
    },
    ...(item.runConfig ? { runConfig: item.runConfig } : {}),
  } as ExportedMessageRepositoryItem;
}

/** Loads and saves the messages of the open chat. */
function useChatHistory(): RuntimeAdapters {
  const aui = useAui();
  const history = useMemo<ThreadHistoryAdapter>(() => {
    const save = async (item: ExportedMessageRepositoryItem) => {
      // The first message can come before the chat is stored.
      const { remoteId } = await aui.threadListItem().initialize();
      await appendChatMessage(remoteId, item as unknown as StoredMessageItem);
    };
    return {
      async load() {
        const { remoteId } = aui.threadListItem().getState();
        if (!remoteId) return { messages: [] };
        const stored = await listChatMessages(remoteId);
        const messages = stored.flatMap((item) => toRepositoryItem(item) ?? []);
        if (messages.length < stored.length) {
          console.warn(`Skipped ${stored.length - messages.length} broken messages of chat ${remoteId}`);
        }
        return { messages };
      },
      append: save,
      update: save,
    };
  }, [aui]);
  return useMemo(() => ({ history }), [history]);
}

/**
 * The chat list of the AI panel, stored per notes folder by the backend.
 * `beforeDelete` stops the tool of a chat before the chat goes away; the
 * remote id is also the thread id of the model adapter.
 */
export function createChatListAdapter(
  storeKey: string,
  beforeDelete: (id: string) => void,
): RemoteThreadListAdapter {
  return {
    storeKey,
    async list() {
      return { threads: (await listChats()).map(metadata) };
    },
    async initialize(_localId, options) {
      const chat = await createChat(options?.custom);
      return { remoteId: chat.id };
    },
    rename: renameChat,
    updateCustom: setChatCustom,
    archive: (id) => setChatArchived(id, true),
    unarchive: (id) => setChatArchived(id, false),
    delete(id) {
      beforeDelete(id);
      return deleteChat(id);
    },
    async fetch(id) {
      return metadata(await getChat(id));
    },
    // assistant-ui expects the adapter to store the title it streams.
    async generateTitle(remoteId, messages) {
      const title = chatTitle(messages);
      await renameChat(remoteId, title);
      return createAssistantStream((controller) => {
        controller.appendText(title);
      });
    },
    unstable_useAdapters: useChatHistory,
  };
}
