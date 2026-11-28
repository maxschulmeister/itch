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
  /** Adds a message, or replaces the message with the same id. */
  append: (id: string, item: StoredMessageItem) => Promise<void>;
}

/**
 * The chats in the app data folder: of the notes folder, or with `file` of
 * that file. `file` gives the current path: it changes when an untitled
 * file is saved, and the backend moves its chats.
 */
export function chatStore(file?: () => string): ChatStore {
  const call = <T>(command: string, args: Record<string, unknown> = {}) =>
    invoke<T>(command, { ...args, file: file?.() ?? null });
  return {
    list: () => call("ai_chat_list"),
    create: (custom) => call("ai_chat_create", { custom: custom ?? null }),
    get: (id) => call("ai_chat_get", { id }),
    rename: (id, title) => call("ai_chat_rename", { id, title }),
    setArchived: (id, archived) => call("ai_chat_set_archived", { id, archived }),
    setCustom: (id, custom) => call("ai_chat_set_custom", { id, custom: custom ?? null }),
    delete: (id) => call("ai_chat_delete", { id }),
    messages: (id) => call("ai_chat_messages", { id }),
    append: (id, item) => call("ai_chat_append", { id, item }),
  };
}
