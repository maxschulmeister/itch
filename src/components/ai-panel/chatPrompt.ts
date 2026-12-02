import type { ThreadMessage } from "@assistant-ui/react";
import type { AiProvider, AiToolAccess } from "../../services/inlineAi";
import { documentEditInstruction } from "./documentEdit";

/** Maximum characters of one note in a prompt, like the inline AI. */
const NOTE_BUDGET_CHARS = 24_000;

/** True when the prompt gets all of the text, not a shortened version. */
export const fitsPrompt = (text: string) => text.length <= NOTE_BUDGET_CHARS;

/** The CLI session of a chat: its tool, tool access, and the message ids it has seen. */
export interface ChatSession {
  provider: AiProvider;
  /** Undefined: no tools. */
  tools: AiToolAccess | undefined;
  seen: string[];
}

/**
 * True when the new message list continues what the session has seen: then
 * only the new message goes to the tool. After a retry, an edit or a branch
 * switch, the tool must start again with the transcript of the branch. A
 * new tool or tool access also starts the tool again.
 */
export function continuesSession(
  session: ChatSession | undefined,
  provider: AiProvider,
  tools: ChatSession["tools"],
  messageIds: string[],
): boolean {
  if (!session || session.provider !== provider || session.tools !== tools) return false;
  const earlier = messageIds.slice(0, -1);
  return (
    earlier.length === session.seen.length &&
    earlier.every((id, index) => id === session.seen[index])
  );
}

/** The text parts of a message, without reasoning. */
export function messageText(message: Pick<ThreadMessage, "content">): string {
  return message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n");
}

/** The checkpoint of the notes folder before an answer, if it has one. */
export function messageCheckpoint(message: Pick<ThreadMessage, "metadata">): string | null {
  const checkpoint = message.metadata.custom?.checkpoint;
  return typeof checkpoint === "string" ? checkpoint : null;
}

export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
}

export interface ChatNote {
  title: string;
  path: string;
  /** Where a note outside the notes folder lives, for example "Outline". */
  source?: string;
  content: string;
}

export interface ChatPromptInput {
  /** Earlier messages that the tool has not seen. */
  history: ChatTurn[];
  message: string;
  notes: ChatNote[];
  /** Folders that the user mentions, relative to the notes folder. */
  folders?: string[];
  selection?: { title: string; text: string };
  /** The title of the document that the answer can edit (see `documentEdit`). */
  editableDocument?: string;
}

function attribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function shorten(text: string): string {
  return fitsPrompt(text) ? text : `${text.slice(0, NOTE_BUDGET_CHARS)}\n[…]`;
}

/** The prompt text of one chat turn: transcript, context, then the message. */
export function buildChatPrompt({
  history,
  message,
  notes,
  folders = [],
  selection,
  editableDocument,
}: ChatPromptInput): string {
  const parts: string[] = [];
  if (history.length > 0) {
    const turns = history.map(
      ({ role, text }) => `<${role}>\n${text}\n</${role}>`,
    );
    parts.push(
      `Earlier messages of this chat:\n<transcript>\n${turns.join("\n")}\n</transcript>`,
    );
  }
  for (const note of notes) {
    // An unsaved file or a connection document has no path that means something.
    const path = note.path ? ` path="${attribute(note.path)}"` : "";
    const source = note.source ? ` source="${attribute(note.source)}"` : "";
    parts.push(`<note title="${attribute(note.title)}"${path}${source}>\n${shorten(note.content)}\n</note>`);
  }
  // Only the paths: the agent reads the notes with its tools.
  if (folders.length > 0) {
    const lines = folders.map((folder) => `<folder path="${attribute(folder)}/" />`);
    parts.push(
      "Folders the user points to. Read their notes with your tools when you need them; " +
        `without file tools, say that you cannot read folders.\n${lines.join("\n")}`,
    );
  }
  if (selection) {
    parts.push(
      `<selection note="${attribute(selection.title)}">\n${shorten(selection.text)}\n</selection>`,
    );
  }
  if (editableDocument !== undefined) parts.push(documentEditInstruction(editableDocument));
  parts.push(message);
  return parts.join("\n\n");
}
