import type { ChatModelAdapter, ChatModelRunResult } from "@assistant-ui/react";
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
  messageText,
  type ChatNote,
  type ChatSession,
} from "./chatPrompt";

/** The AI tool, model and thinking level of the next turn. */
export interface ChatRunSettings {
  provider: AiProvider | null;
  model: string;
  thinking: string;
}

/** The context of a turn, read when the turn starts. */
export interface ChatContext {
  notes: ChatNote[];
  selection?: { title: string; text: string };
}

export interface ChatAdapter extends ChatModelAdapter {
  /** Stops the tool of a chat. Its open run ends as stopped. */
  close(threadId: string): void;
  /** Stops the tools of all chats. */
  closeAll(): void;
}

/** The CLI session of a chat, and the end of its open run. */
interface Session extends ChatSession {
  id: string;
  endRun?: () => void;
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
}: {
  /** Resolves when the AI settings are loaded. */
  getSettings: () => Promise<ChatRunSettings>;
  readContext: () => Promise<ChatContext>;
  /**
   * Runs right before the prompt goes to the tool. Returns the checkpoint
   * of the notes folder, or null without checkpoints.
   */
  beforeTurn?: () => Promise<string | null>;
}): ChatAdapter {
  const sessions = new Map<string, Session>();

  // The backend sends no event for the open run of a closed session.
  const close = (threadId: string) => {
    const session = sessions.get(threadId);
    if (!session) return;
    sessions.delete(threadId);
    session.endRun?.();
    void closeAiSession(session.id);
  };

  return {
    close,
    closeAll() {
      for (const threadId of [...sessions.keys()]) close(threadId);
    },

    async *run({
      messages,
      abortSignal,
      unstable_threadId,
      unstable_assistantMessageId,
    }) {
      const { provider, model, thinking } = await getSettings();
      if (abortSignal.aborted) return;
      if (!provider) throw new Error(NO_AI_TOOL);
      const threadId = unstable_threadId ?? "";
      // One running tool per panel: other chats start again when used.
      for (const other of [...sessions.keys()]) {
        if (other !== threadId) close(other);
      }
      const ids = messages.map((message) => message.id);
      const continues = continuesSession(sessions.get(threadId), provider, ids);
      if (!continues) close(threadId);

      // Save the open note and a checkpoint before the context is read: the
      // save can rename the note.
      const checkpoint = (await beforeTurn?.()) ?? null;
      if (abortSignal.aborted) return;
      const metadata = checkpoint ? { custom: { checkpoint } } : undefined;
      // The answer gets its checkpoint at once, also when it ends early.
      if (metadata) yield { metadata, content: [] };

      const last = messages[messages.length - 1];
      const instruction = buildChatPrompt({
        history: continues
          ? []
          : messages.slice(0, -1).map((message) => ({
              role: message.role === "user" ? "user" : "assistant",
              text: messageText(message),
            })),
        message: last ? messageText(last) : "",
        ...(await readContext()),
      });
      if (abortSignal.aborted) return;

      const session: Session = sessions.get(threadId) ?? {
        id: `chat-${crypto.randomUUID()}`,
        provider,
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
          model: model || undefined,
          thinking: thinking || undefined,
        },
        queue.push,
      ).catch(queue.fail);

      let reasoning = "";
      let text = "";
      let answered = false;
      // A part only once it has text: an empty last part would end the
      // streaming state of the part before it.
      const result = (): ChatModelRunResult => ({
        metadata,
        content: [
          ...(reasoning ? [{ type: "reasoning" as const, text: reasoning }] : []),
          ...(text ? [{ type: "text" as const, text }] : []),
        ],
      });
      try {
        for (;;) {
          const event = await queue.next();
          if (event.type === "error") throw new Error(event.message);
          if (event.type === "done") {
            text = event.text || text;
            answered = !event.aborted && !abortSignal.aborted;
            // A run that `close` ended shows as stopped, like a Stop.
            yield event.aborted && !abortSignal.aborted
              ? { ...result(), status: { type: "incomplete", reason: "cancelled" } }
              : result();
            return;
          }
          if (event.type === "delta") text += event.text;
          else reasoning += event.text;
          yield result();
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
    },
  };
}
