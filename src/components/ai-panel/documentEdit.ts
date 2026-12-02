import type { ThreadMessage } from "@assistant-ui/react";

/**
 * An answer can change the document of a file window: it gives the complete
 * new version between a `<document>` line and a `</document>` line. Itch
 * puts that version into the editor, and the chat shows the rest.
 */

const OPEN = /^<document>[ \t]*$/m;
const CLOSE = /^<\/document>[ \t]*$/m;

/** What the model must know to edit the document `title`. */
export function documentEditInstruction(title: string): string {
  return (
    `You can edit the document "${title}" above: Itch puts your new version into the editor, ` +
    "and the user can undo it. Edit it when the user wants content in the document or a change " +
    "to it, for example to write, add, rewrite, shorten, fix or translate it. If the document is " +
    "empty, put new content into it. To edit, write one short sentence about the change, then the " +
    "complete new document between a line <document> and a line </document>, with no code fence " +
    "around it. Keep the parts that the user did not ask to change. Answer questions about the " +
    "document in the chat, without the block."
  );
}

export interface DocumentEdit {
  /** The answer without the document. */
  text: string;
  /** The new document. Null when the answer has none, or not all of it yet. */
  document: string | null;
  /** True while the answer streams the document. */
  writing: boolean;
}

/**
 * What an answer did with the document: `writing` while it streams the new
 * version, then `applied`, `unchanged`, `changed` when the user changed the
 * document during the answer (Itch keeps the user's version), or `failed`
 * when the new version does not fit the editor.
 */
const EDIT_STATES = ["writing", "applied", "unchanged", "changed", "failed"] as const;
export type DocumentEditState = (typeof EDIT_STATES)[number];

const isEditState = (value: unknown): value is DocumentEditState =>
  (EDIT_STATES as readonly unknown[]).includes(value);

/** What the answer did with the document, if it edited it. */
export function messageEdit(message: Pick<ThreadMessage, "metadata">): DocumentEditState | null {
  const edit = message.metadata.custom?.edit;
  return isEditState(edit) ? edit : null;
}

/** The new document of an answer that edited it. */
export function messageDocument(message: Pick<ThreadMessage, "metadata">): string | null {
  const document = message.metadata.custom?.document;
  return typeof document === "string" ? document : null;
}

export function splitDocumentEdit(answer: string): DocumentEdit {
  const open = OPEN.exec(answer);
  if (!open) return { text: answer, document: null, writing: false };
  const before = answer.slice(0, open.index).trim();
  // The line break after the open tag is not part of the document.
  const rest = answer.slice(open.index + open[0].length + 1);
  const close = CLOSE.exec(rest);
  if (!close) return { text: before, document: null, writing: true };
  const after = rest.slice(close.index + close[0].length).trim();
  return {
    text: [before, after].filter(Boolean).join("\n\n"),
    document: rest.slice(0, close.index).replace(/\n$/, ""),
    writing: false,
  };
}
