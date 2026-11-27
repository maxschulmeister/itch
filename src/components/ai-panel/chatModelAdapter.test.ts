import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatModelRunOptions, ChatModelRunResult } from "@assistant-ui/react";
import type { AiEvent, AiPromptRequest } from "../../services/inlineAi";
import { createChatAdapter } from "./chatModelAdapter";

const ai = vi.hoisted(() => ({
  prompts: [] as { sessionId: string; request: AiPromptRequest }[],
  script: [] as AiEvent[],
  promptAi: vi.fn(),
  abortAi: vi.fn(() => Promise.resolve()),
  closeAiSession: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../services/inlineAi", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  promptAi: ai.promptAi,
  abortAi: ai.abortAi,
  closeAiSession: ai.closeAiSession,
}));

beforeEach(() => {
  ai.prompts.length = 0;
  ai.script = [{ type: "delta", text: "Hi" }, { type: "done", text: "Hi", aborted: false }];
  ai.promptAi.mockReset();
  ai.promptAi.mockImplementation(
    (_provider: string, sessionId: string, request: AiPromptRequest, onEvent: (e: AiEvent) => void) => {
      ai.prompts.push({ sessionId, request });
      for (const event of ai.script) onEvent(event);
      return Promise.resolve();
    },
  );
  ai.abortAi.mockClear();
  ai.closeAiSession.mockClear();
});

function message(id: string, role: "user" | "assistant", text: string) {
  return { id, role, content: [{ type: "text", text }] };
}

function options(
  messages: ReturnType<typeof message>[],
  assistantId: string,
  signal = new AbortController().signal,
  threadId = "t1",
): ChatModelRunOptions {
  return {
    messages,
    abortSignal: signal,
    unstable_threadId: threadId,
    unstable_assistantMessageId: assistantId,
  } as unknown as ChatModelRunOptions;
}

async function run(
  adapter: ReturnType<typeof createChatAdapter>,
  opts: ChatModelRunOptions,
): Promise<ChatModelRunResult[]> {
  const results: ChatModelRunResult[] = [];
  const out = adapter.run(opts) as AsyncGenerator<ChatModelRunResult>;
  for await (const result of out) results.push(result);
  return results;
}

function adapter(context = { notes: [] }) {
  return createChatAdapter({
    getSettings: () => Promise.resolve({ provider: "pi", model: "m1", thinking: "low" }),
    readContext: () => Promise.resolve(context),
  });
}

/** promptAi that streams one delta and keeps the run open. */
function holdRuns() {
  const senders: ((event: AiEvent) => void)[] = [];
  ai.promptAi.mockImplementation(
    (_p: string, sessionId: string, request: AiPromptRequest, onEvent: (e: AiEvent) => void) => {
      ai.prompts.push({ sessionId, request });
      senders.push(onEvent);
      onEvent({ type: "delta", text: "Par" });
      return Promise.resolve();
    },
  );
  return senders;
}

async function drain(out: AsyncGenerator<ChatModelRunResult>) {
  const results: ChatModelRunResult[] = [];
  for await (const result of out) results.push(result);
  return results;
}

describe("chat model adapter", () => {
  it("streams thinking and text as content parts of a chat prompt", async () => {
    ai.script = [
      { type: "reasoning", text: "hm" },
      { type: "delta", text: "Hel" },
      { type: "delta", text: "lo" },
      { type: "done", text: "Hello", aborted: false },
    ];
    const chat = adapter({
      notes: [{ title: "N", path: "n", content: "body" }],
    } as never);
    const results = await run(chat, options([message("u1", "user", "Hi")], "a1"));
    expect(results.map((r) => r.content)).toEqual([
      [{ type: "reasoning", text: "hm" }],
      [{ type: "reasoning", text: "hm" }, { type: "text", text: "Hel" }],
      [{ type: "reasoning", text: "hm" }, { type: "text", text: "Hello" }],
      [{ type: "reasoning", text: "hm" }, { type: "text", text: "Hello" }],
    ]);
    expect(ai.prompts[0].request).toMatchObject({
      kind: "chat",
      model: "m1",
      thinking: "low",
      instruction: '<note title="N" path="n">\nbody\n</note>\n\nHi',
    });
  });

  it("continues the session, and starts again with the transcript after a retry", async () => {
    const chat = adapter();
    await run(chat, options([message("u1", "user", "Hi")], "a1"));
    const turn2 = [message("u1", "user", "Hi"), message("a1", "assistant", "Hi"), message("u2", "user", "More")];
    await run(chat, options(turn2, "a2"));
    expect(ai.prompts[1].sessionId).toBe(ai.prompts[0].sessionId);
    expect(ai.prompts[1].request.instruction).toBe("More");

    // A retry of the second answer: the tool has seen a2, which is not on the branch.
    await run(chat, options(turn2, "a2b"));
    expect(ai.prompts[2].sessionId).not.toBe(ai.prompts[0].sessionId);
    expect(ai.closeAiSession).toHaveBeenCalledWith(ai.prompts[0].sessionId);
    expect(ai.prompts[2].request.instruction).toContain("<user>\nHi\n</user>\n<assistant>\nHi\n</assistant>");
    expect(ai.prompts[2].request.instruction.endsWith("More")).toBe(true);
  });

  it("fails the run on an error and starts a new session next time", async () => {
    ai.script = [{ type: "error", message: "No API key." }];
    const chat = adapter();
    await expect(run(chat, options([message("u1", "user", "Hi")], "a1"))).rejects.toThrow("No API key.");
    expect(ai.closeAiSession).toHaveBeenCalledWith(ai.prompts[0].sessionId);
    ai.script = [{ type: "done", text: "ok", aborted: false }];
    await run(chat, options([message("u1", "user", "Hi")], "a1b"));
    expect(ai.prompts[1].sessionId).not.toBe(ai.prompts[0].sessionId);
  });

  it("stops the tool when the run is cancelled, and replays the branch next time", async () => {
    const senders = holdRuns();
    const controller = new AbortController();
    const chat = adapter();
    const out = chat.run(options([message("u1", "user", "Hi")], "a1", controller.signal)) as AsyncGenerator<ChatModelRunResult>;
    expect((await out.next()).value?.content).toEqual([{ type: "text", text: "Par" }]);
    controller.abort();
    expect(ai.abortAi).toHaveBeenCalledWith(ai.prompts[0].sessionId);
    senders[0]({ type: "done", text: "", aborted: true });
    const rest = await drain(out);
    expect(rest[rest.length - 1]?.content).toEqual([{ type: "text", text: "Par" }]);

    // The stopped answer may not have reached the tool: start again.
    ai.promptAi.mockReset();
    ai.promptAi.mockImplementation((_p: string, sessionId: string, request: AiPromptRequest, onEvent: (e: AiEvent) => void) => {
      ai.prompts.push({ sessionId, request });
      onEvent({ type: "done", text: "ok", aborted: false });
      return Promise.resolve();
    });
    await run(chat, options([message("u1", "user", "Hi"), message("a1", "assistant", "Par"), message("u2", "user", "Go on")], "a2"));
    expect(ai.prompts[1].sessionId).not.toBe(ai.prompts[0].sessionId);
    expect(ai.prompts[1].request.instruction).toContain("<transcript>");
  });

  it("sends nothing when the run is cancelled before the prompt", async () => {
    const controller = new AbortController();
    const chat = createChatAdapter({
      getSettings: () => Promise.resolve({ provider: "pi", model: "", thinking: "" }),
      readContext: () => {
        controller.abort();
        return Promise.resolve({ notes: [] });
      },
    });
    await run(chat, options([message("u1", "user", "Hi")], "a1", controller.signal));
    expect(ai.promptAi).not.toHaveBeenCalled();
  });

  it("ends the open run of a chat when a turn in another chat closes its tool", async () => {
    const senders = holdRuns();
    const chat = adapter();
    const first = chat.run(options([message("u1", "user", "Hi")], "a1", undefined, "t1")) as AsyncGenerator<ChatModelRunResult>;
    await first.next();
    const second = chat.run(options([message("v1", "user", "Other")], "b1", undefined, "t2")) as AsyncGenerator<ChatModelRunResult>;
    await second.next();

    expect(ai.closeAiSession).toHaveBeenCalledWith(ai.prompts[0].sessionId);
    expect((await drain(first)).slice(-1)[0]).toEqual({
      content: [{ type: "text", text: "Par" }],
      status: { type: "incomplete", reason: "cancelled" },
    });
    senders[1]({ type: "done", text: "Done", aborted: false });
    expect((await drain(second)).slice(-1)[0]?.content).toEqual([{ type: "text", text: "Done" }]);
  });

  it("saves a checkpoint before the prompt and puts it on the answer", async () => {
    const order: string[] = [];
    ai.promptAi.mockImplementationOnce((_p: string, sessionId: string, request: AiPromptRequest, onEvent: (e: AiEvent) => void) => {
      order.push("prompt");
      ai.prompts.push({ sessionId, request });
      onEvent({ type: "done", text: "Hi", aborted: false });
      return Promise.resolve();
    });
    const chat = createChatAdapter({
      getSettings: () => Promise.resolve({ provider: "pi", model: "", thinking: "" }),
      readContext: () => {
        order.push("context");
        return Promise.resolve({ notes: [] });
      },
      beforeTurn: () => {
        order.push("checkpoint");
        return Promise.resolve("c0ffee");
      },
    });
    const results = await run(chat, options([message("u1", "user", "Hi")], "a1"));
    expect(order).toEqual(["checkpoint", "context", "prompt"]);
    expect(results[0]).toEqual({ metadata: { custom: { checkpoint: "c0ffee" } }, content: [] });
    expect(results.every((r) => r.metadata?.custom?.checkpoint === "c0ffee")).toBe(true);
  });

  it("asks for an AI tool when none is installed", async () => {
    const chat = createChatAdapter({
      getSettings: () => Promise.resolve({ provider: null, model: "", thinking: "" }),
      readContext: () => Promise.resolve({ notes: [] }),
    });
    await expect(run(chat, options([message("u1", "user", "Hi")], "a1"))).rejects.toThrow(/AI tool/);
  });
});
