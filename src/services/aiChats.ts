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
