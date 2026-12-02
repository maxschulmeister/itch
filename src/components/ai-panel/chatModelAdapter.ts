import type { ChatModelAdapter, ChatModelRunOptions, ChatModelRunResult } from "@assistant-ui/react";
import type { ReadonlyJSONValue } from "assistant-stream/utils";
import {
  abortAi,
  closeAiSession,
  NO_AI_TOOL,
  promptAi,
  type AiEvent,
  type AiProvider,
} from "../../services/inlineAi";
import {
  buildChatPrompt,
  continuesSession,
  fitsPrompt,
  messageText,
  type ChatPromptInput,
  type ChatSession,
} from "./chatPrompt";
import { splitDocumentEdit, type DocumentEditState } from "./documentEdit";

/** The AI tool, model and thinking level of the next turn. */
export interface ChatRunSettings {
  provider: AiProvider | null;
  model: string;
  thinking: string;
}

/** The context of a turn, read when the turn starts. */
export type ChatContext = Pick<ChatPromptInput, "notes" | "folders" | "selection">;

/** The document of a file window, which an answer can edit. */
export interface ChatDocument {
  /** Its markdown now. Null when it is not in the editor. */
  read: () => string | null;
  /** Replaces all of it, as one undo step. */
  replace: (markdown: string) => void;
}

export interface ChatAdapter extends ChatModelAdapter {
  /** Stops the tool of a chat. Its open run ends as stopped. */
  close(threadId: string): void;
  /** Stops the tools of all chats. */
  closeAll(): void;
  /** True while an answer runs, in any chat. */
  isRunning(): boolean;
}

type Part =
  | { type: "text" | "reasoning"; text: string }
  | {
      type: "tool-call";
      toolCallId: string;
      toolName: string;
      args: Record<string, ReadonlyJSONValue>;
      argsText: string;
      result?: string;
      isError?: boolean;
    };

function isObject(value: unknown): value is Record<string, ReadonlyJSONValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The CLI session of a chat, and the end of its open run. */
interface Session extends ChatSession {
  id: string;
  endRun?: () => void;
}

/**
 * The parts to show, without the new document of the answer, and that
 * document. The view and the edit use the same split.
 */
function splitParts(parts: Part[]) {
  let writing = false;
  let document: string | null = null;
  const content = parts.flatMap((part) => {
    if (part.type !== "text") return [part];
    const split = splitDocumentEdit(part.text);
    writing ||= split.writing;
    document ??= split.document;
    return split.text ? [{ ...part, text: split.text }] : [];
  });
  return { content, writing, document };
}

/** Turns the event callback of `promptAi` into events to await. */
function eventQueue() {
  const events: AiEvent[] = [];
  let wake: (() => void) | null = null;
  let failure: { error: unknown } | null = null;
  const notify = () => {
    wake?.();
    wake = null;
  };
  return {
    push(event: AiEvent) {
      events.push(event);
      notify();
    },
    fail(error: unknown) {
      failure = { error };
      notify();
    },
    async next(): Promise<AiEvent> {
      while (events.length === 0) {
        if (failure) throw failure.error;
        await new Promise<void>((resolve) => (wake = resolve));
      }
      return events.shift()!;
    },
  };
}

/**
 * The assistant-ui model adapter of the chat panel. Each chat has one CLI
 * session; see `continuesSession` for when a turn starts a new one.
 */
export function createChatAdapter({
  getSettings,
  readContext,
  beforeTurn,
  tools: withTools = true,
  document,
}: {
  /** Resolves when the AI settings are loaded. */
  getSettings: () => Promise<ChatRunSettings>;
  readContext: () => Promise<ChatContext>;
  /**
   * Runs right before the prompt goes to the tool. Returns the checkpoint
   * of the notes folder, or null without checkpoints.
   */
  beforeTurn?: () => Promise<string | null>;
  /** False: the chat gets no tools, as in a file window. */
  tools?: boolean;
  /** The document that the answers can edit, in a file window. */
  document?: ChatDocument;
}): ChatAdapter {
  const sessions = new Map<string, Session>();
  /** The turns that run now, in all chats. */
  let runs = 0;

  // The backend sends no event for the open run of a closed session.
  const close = (threadId: string) => {
    const session = sessions.get(threadId);
    if (!session) return;
    sessions.delete(threadId);
    session.endRun?.();
    void closeAiSession(session.id);
  };

  /** One turn of a chat. */
  async function* turn({
    messages,
    abortSignal,
    unstable_threadId,
    unstable_assistantMessageId,
  }: ChatModelRunOptions): AsyncGenerator<ChatModelRunResult, void> {
    const { provider, model, thinking } = await getSettings();
    if (abortSignal.aborted) return;
    if (!provider) throw new Error(NO_AI_TOOL);
    const threadId = unstable_threadId ?? "";
    // One running tool per panel: other chats start again when used.
    for (const other of [...sessions.keys()]) {
      if (other !== threadId) close(other);
    }

    // Save the open note and a checkpoint before the context is read: the
    // save can rename the note.
    const checkpoint = (await beforeTurn?.()) ?? null;
    if (abortSignal.aborted) return;
    const metadata = checkpoint ? { custom: { checkpoint } } : undefined;
    // The answer gets its checkpoint at once, also when it ends early.
    if (metadata) yield { metadata, content: [] };
    // Changes to files only with a checkpoint to restore them.
    const tools = withTools ? (checkpoint ? "write" : "read") : undefined;

    const ids = messages.map((message) => message.id);
    const continues = continuesSession(sessions.get(threadId), provider, tools, ids);
    if (!continues) close(threadId);

    const context = await readContext();
    if (abortSignal.aborted) return;
    // The answer can edit the document only when the turn has all of it:
    // the user can remove its badge, and a long note is shortened.
    const base = document?.read() ?? null;
    const editable =
      base !== null && fitsPrompt(base)
        ? context.notes.find((note) => note.content === base)
        : undefined;
    const last = messages[messages.length - 1];
    const instruction = buildChatPrompt({
      history: continues
        ? []
        : messages.slice(0, -1).map((message) => ({
            role: message.role === "user" ? "user" : "assistant",
            text: messageText(message),
          })),
      message: last ? messageText(last) : "",
      ...context,
      editableDocument: editable?.title,
    });

    const session: Session = sessions.get(threadId) ?? {
      id: `chat-${crypto.randomUUID()}`,
      provider,
      tools,
      seen: [],
    };
    sessions.set(threadId, session);
    const queue = eventQueue();
    session.endRun = () => queue.push({ type: "done", text: "", aborted: true });
    // The backend ends a stopped run with an aborted `done`. A stop that
    // comes before the backend has the session finds no run: end it here.
    const stop = () =>
      void abortAi(session.id).then(
        () => queue.push({ type: "done", text: "", aborted: true }),
        queue.fail,
      );
    abortSignal.addEventListener("abort", stop);
    promptAi(
      provider,
      session.id,
      {
        instruction,
        kind: "chat",
        tools,
        model: model || undefined,
        thinking: thinking || undefined,
      },
      queue.push,
    ).catch(queue.fail);

    // The parts in the order of the events. A part only once it has
    // content: an empty last part would end the streaming state of the
    // part before it.
    let parts: Part[] = [];
    const addText = (type: "text" | "reasoning", text: string) => {
      if (!text) return;
      const last = parts[parts.length - 1];
      parts =
        last?.type === type
          ? [...parts.slice(0, -1), { type, text: last.text + text }]
          : [...parts, { type, text }];
    };
    const isCall = (id: string) => (part: Part) => part.type === "tool-call" && part.toolCallId === id;
    let answered = false;
    let edit: { edit: DocumentEditState; document?: string } | null = null;
    const result = (): ChatModelRunResult => {
      if (!editable) return { metadata, content: parts };
      // The new document shows as the edit state, not as text.
      const { content, writing } = splitParts(parts);
      const custom = edit ?? (writing ? { edit: "writing" as const } : null);
      return {
        metadata: custom ? { custom: { ...metadata?.custom, ...custom } } : metadata,
        content,
      };
    };
    // Puts the new document of a whole answer into the editor, unless the
    // user changed the document during the answer.
    const applyEdit = () => {
      const next = splitParts(parts).document;
      if (next === null || !document) return;
      if (next === base) {
        edit = { edit: "unchanged" };
      } else if (document.read() === base) {
        // The editor can reject the markdown: the answer keeps the version.
        try {
          document.replace(next);
          edit = { edit: "applied", document: next };
        } catch (error) {
          console.error("Failed to apply the document edit:", error);
          edit = { edit: "failed", document: next };
        }
      } else {
        edit = { edit: "changed", document: next };
      }
    };
    try {
      for (;;) {
        const event = await queue.next();
        if (event.type === "error") throw new Error(event.message);
        if (event.type === "done") {
          // The streamed text is the answer: with tools, the final text of
          // some tools is only their last message. The final text counts
          // only when nothing was streamed.
          if (!parts.some((part) => part.type === "text")) addText("text", event.text);
          answered = !event.aborted && !abortSignal.aborted;
          if (answered && editable) applyEdit();
          // A run that `close` ended shows as stopped, like a Stop.
          yield event.aborted && !abortSignal.aborted
            ? { ...result(), status: { type: "incomplete", reason: "cancelled" } }
            : result();
          return;
        }
        const before = parts;
        if (event.type === "toolCall") {
          const args = isObject(event.input) ? event.input : {};
          // A tool can send a call again, with its input: update it. A
          // call again without a name keeps the name.
          const old = parts.find(isCall(event.id));
          const call = {
            type: "tool-call" as const,
            toolCallId: event.id,
            toolName: event.name || (old?.type === "tool-call" ? old.toolName : "tool"),
            args,
            argsText: JSON.stringify(args),
          };
          if (!old) {
            parts = [...parts, call];
          } else if (old.type === "tool-call" && (old.toolName !== call.toolName || old.argsText !== call.argsText)) {
            parts = parts.map((part) => (isCall(event.id)(part) ? { ...part, ...call } : part));
          }
        } else if (event.type === "toolResult") {
          if (parts.some(isCall(event.id))) {
            parts = parts.map((part) =>
              isCall(event.id)(part) ? { ...part, result: event.output, isError: event.isError } : part,
            );
          }
        } else {
          addText(event.type === "delta" ? "text" : "reasoning", event.text);
        }
        // Nothing new, nothing to show.
        if (parts !== before) yield result();
      }
    } finally {
      abortSignal.removeEventListener("abort", stop);
      session.endRun = undefined;
      if (answered) {
        session.seen = [...ids, unstable_assistantMessageId ?? ""];
      } else if (sessions.get(threadId) === session) {
        // Stopped, failed, or left early: the tool may not have the
        // whole turn. The next turn starts again with the transcript.
        close(threadId);
      }
    }
  }

  return {
    close,
    closeAll() {
      for (const threadId of [...sessions.keys()]) close(threadId);
    },
    isRunning: () => runs > 0,

    async *run(options) {
      // Counted from the start: a turn first waits for the settings and the
      // context, before the tool runs.
      runs += 1;
      try {
        yield* turn(options);
      } finally {
        runs -= 1;
      }
    },
  };
}
