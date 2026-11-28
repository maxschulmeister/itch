import { invoke } from "@tauri-apps/api/core";

/** A chat of the AI panel, as stored in the app data folder. */
export interface StoredChat {
  id: string;
  title?: string;
  archived: boolean;
  custom?: Record<string, unknown>;
  /** Milliseconds since the Unix epoch. */
  createdAt: number;
  updatedAt: number;
}

/** One message of the assistant-ui message tree, stored as JSON. */
export interface StoredMessageItem {
  parentId: string | null;
  message: Record<string, unknown>;
  runConfig?: unknown;
}

export const listChats = () => invoke<StoredChat[]>("ai_chat_list");

export const createChat = (custom?: Record<string, unknown>) =>
  invoke<StoredChat>("ai_chat_create", { custom: custom ?? null });

export const getChat = (id: string) => invoke<StoredChat>("ai_chat_get", { id });

export const renameChat = (id: string, title: string) =>
  invoke<void>("ai_chat_rename", { id, title });

export const setChatArchived = (id: string, archived: boolean) =>
  invoke<void>("ai_chat_set_archived", { id, archived });

export const setChatCustom = (id: string, custom?: Record<string, unknown>) =>
  invoke<void>("ai_chat_set_custom", { id, custom: custom ?? null });

export const deleteChat = (id: string) => invoke<void>("ai_chat_delete", { id });

export const listChatMessages = (id: string) =>
  invoke<StoredMessageItem[]>("ai_chat_messages", { id });

/** Adds a message, or replaces the message with the same id. */
export const appendChatMessage = (id: string, item: StoredMessageItem) =>
  invoke<void>("ai_chat_append", { id, item });

/** Where the AI panel keeps its chats. */
export interface ChatStore {
  list: () => Promise<StoredChat[]>;
  create: (custom?: Record<string, unknown>) => Promise<StoredChat>;
  get: (id: string) => Promise<StoredChat>;
  rename: (id: string, title: string) => Promise<void>;
  setArchived: (id: string, archived: boolean) => Promise<void>;
  setCustom: (id: string, custom?: Record<string, unknown>) => Promise<void>;
  delete: (id: string) => Promise<void>;
  messages: (id: string) => Promise<StoredMessageItem[]>;
  append: (id: string, item: StoredMessageItem) => Promise<void>;
}

/** The chats of the notes folder, in the app data folder. */
export const folderChatStore: ChatStore = {
  list: listChats,
  create: createChat,
  get: getChat,
  rename: renameChat,
  setArchived: setChatArchived,
  setCustom: setChatCustom,
  delete: deleteChat,
  messages: listChatMessages,
  append: appendChatMessage,
};

/** Chats in memory, for a file window: they end with the window. */
export function memoryChatStore(): ChatStore {
  const chats = new Map<string, { chat: StoredChat; messages: StoredMessageItem[] }>();
  const entry = (id: string) => {
    const found = chats.get(id);
    if (!found) throw new Error(`No chat ${id}`);
    return found;
  };
  const change = (id: string, update: Partial<StoredChat>) => {
    const found = entry(id);
    found.chat = { ...found.chat, ...update };
  };
  return {
    list: async () =>
      [...chats.values()].map(({ chat }) => chat).sort((a, b) => b.updatedAt - a.updatedAt),
    async create(custom) {
      const now = Date.now();
      const chat: StoredChat = { id: crypto.randomUUID(), archived: false, custom, createdAt: now, updatedAt: now };
      chats.set(chat.id, { chat, messages: [] });
      return chat;
    },
    get: async (id) => entry(id).chat,
    rename: async (id, title) => change(id, { title }),
    setArchived: async (id, archived) => change(id, { archived }),
    setCustom: async (id, custom) => change(id, { custom }),
    delete: async (id) => {
      chats.delete(id);
    },
    messages: async (id) => entry(id).messages,
    // Like the backend: a message with the same id replaces the old one.
    async append(id, item) {
      const found = entry(id);
      const messageId = item.message.id;
      found.messages = [...found.messages.filter((m) => m.message.id !== messageId), item];
      found.chat = { ...found.chat, updatedAt: Date.now() };
    },
  };
}
