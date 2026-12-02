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

  it("knows when an answer runs, in any chat", async () => {
    const senders = holdRuns();
    const chat = adapter();
    expect(chat.isRunning()).toBe(false);
    const out = chat.run(options([message("u1", "user", "Hi")], "a1", undefined, "other")) as AsyncGenerator<ChatModelRunResult>;
    await out.next();
    expect(chat.isRunning()).toBe(true);
    senders[0]({ type: "done", text: "Par", aborted: false });
    await drain(out);
    expect(chat.isRunning()).toBe(false);
  });

  it("counts a turn as running from its start, also while it waits for the settings", async () => {
    let loaded!: () => void;
    const settings = new Promise<void>((resolve) => (loaded = resolve));
    const chat = createChatAdapter({
      getSettings: () => settings.then(() => ({ provider: "pi" as const, model: "", thinking: "" })),
      readContext: () => Promise.resolve({ notes: [] }),
    });
    const out = chat.run(options([message("u1", "user", "Hi")], "a1")) as AsyncGenerator<ChatModelRunResult>;
    const first = out.next();
    await Promise.resolve();
    expect(chat.isRunning()).toBe(true);
    loaded();
    await first;
    await drain(out);
    expect(chat.isRunning()).toBe(false);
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
    senders[1]({ type: "done", text: "Par", aborted: false });
    expect((await drain(second)).slice(-1)[0]?.content).toEqual([{ type: "text", text: "Par" }]);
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

  it("starts a new session with the transcript when the tool access changes", async () => {
    const checkpoints = ["c0ffee", null];
    const chat = createChatAdapter({
      getSettings: () => Promise.resolve({ provider: "pi", model: "", thinking: "" }),
      readContext: () => Promise.resolve({ notes: [] }),
      beforeTurn: () => Promise.resolve(checkpoints.shift() ?? null),
    });
    await run(chat, options([message("u1", "user", "Hi")], "a1"));
    await run(chat, options([message("u1", "user", "Hi"), message("a1", "assistant", "Hi"), message("u2", "user", "More")], "a2"));
    expect(ai.prompts[1].sessionId).not.toBe(ai.prompts[0].sessionId);
    expect(ai.prompts[1].request.instruction).toContain("<transcript>");
  });

  it("sends no tools for a chat without tools", async () => {
    const chat = createChatAdapter({
      getSettings: () => Promise.resolve({ provider: "pi", model: "", thinking: "" }),
      readContext: () => Promise.resolve({ notes: [] }),
      tools: false,
    });
    await run(chat, options([message("u1", "user", "Hi")], "a1"));
    expect(ai.prompts[ai.prompts.length - 1].request.tools).toBeUndefined();
  });

  it("gives the tools write access only with a checkpoint", async () => {
    const turn = async (checkpoint: string | null) => {
      const chat = createChatAdapter({
        getSettings: () => Promise.resolve({ provider: "pi", model: "", thinking: "" }),
        readContext: () => Promise.resolve({ notes: [] }),
        beforeTurn: () => Promise.resolve(checkpoint),
      });
      await run(chat, options([message("u1", "user", "Hi")], "a1"));
      return ai.prompts[ai.prompts.length - 1].request.tools;
    };
    expect(await turn("c0ffee")).toBe("write");
    expect(await turn(null)).toBe("read");
  });

  it("keeps text, tool calls and their results in order", async () => {
    ai.script = [
      { type: "delta", text: "Let me look. " },
      { type: "toolCall", id: "t1", name: "read", input: { path: "plan.md" } },
      { type: "toolResult", id: "t1", output: "# Plan", isError: false },
      { type: "delta", text: "It is a plan." },
      // With tools, the final text of some tools is only the last message.
      { type: "done", text: "It is a plan.", aborted: false },
    ];
    const results = await run(adapter(), options([message("u1", "user", "Hi")], "a1"));
    expect(results[results.length - 1].content).toEqual([
      { type: "text", text: "Let me look. " },
      {
        type: "tool-call",
        toolCallId: "t1",
        toolName: "read",
        args: { path: "plan.md" },
        argsText: '{"path":"plan.md"}',
        result: "# Plan",
        isError: false,
      },
      { type: "text", text: "It is a plan." },
    ]);
  });

  it("updates a tool call that comes again with its input, and skips empty text", async () => {
    ai.script = [
      { type: "reasoning", text: "" },
      { type: "toolCall", id: "t1", name: "read", input: {} },
      // An update without a name keeps the name of the call.
      { type: "toolCall", id: "t1", name: "", input: { path: "plan.md" } },
      { type: "toolResult", id: "t1", output: "# Plan", isError: false },
      { type: "delta", text: "" },
      { type: "done", text: "", aborted: false },
    ];
    const results = await run(adapter(), options([message("u1", "user", "Hi")], "a1"));
    expect(results[results.length - 1].content).toEqual([
      {
        type: "tool-call",
        toolCallId: "t1",
        toolName: "read",
        args: { path: "plan.md" },
        argsText: '{"path":"plan.md"}',
        result: "# Plan",
        isError: false,
      },
    ]);
  });

  describe("with a document that the answer can edit", () => {
    /** A file window: the document is the open note of each turn. */
    function documentChat(doc: { text: string; included?: boolean }) {
      const replace = vi.fn((markdown: string) => {
        doc.text = markdown;
      });
      const chat = createChatAdapter({
        getSettings: () => Promise.resolve({ provider: "pi", model: "", thinking: "" }),
        readContext: () =>
          Promise.resolve({
            notes: doc.included === false ? [] : [{ title: "Untitled", path: "", content: doc.text }],
          }),
        tools: false,
        document: { read: () => doc.text, replace },
      });
      return { chat, replace };
    }
    const EDIT = "Added them.\n<document>\n- [ ] Ship\n</document>";

    it("puts the new version into the editor and shows the answer without it", async () => {
      ai.script = [{ type: "delta", text: EDIT }, { type: "done", text: EDIT, aborted: false }];
      const doc = { text: "" };
      const { chat, replace } = documentChat(doc);
      const results = await run(chat, options([message("u1", "user", "Write the action items")], "a1"));
      expect(ai.prompts[0].request.instruction).toContain('You can edit the document "Untitled"');
      expect(replace).toHaveBeenCalledExactlyOnceWith("- [ ] Ship");
      const last = results[results.length - 1];
      expect(last.content).toEqual([{ type: "text", text: "Added them." }]);
      expect(last.metadata?.custom).toEqual({ edit: "applied", document: "- [ ] Ship" });
    });

    it("shows that it writes the document while the document streams", async () => {
      const senders = holdRuns();
      const doc = { text: "" };
      const { chat } = documentChat(doc);
      const out = chat.run(options([message("u1", "user", "Write")], "a1")) as AsyncGenerator<ChatModelRunResult>;
      const first = await out.next();
      expect(first.value?.content).toEqual([{ type: "text", text: "Par" }]);
      senders[0]({ type: "delta", text: "t one.\n<document>\n- [ ] Sh" });
      const second = await out.next();
      expect(second.value?.content).toEqual([{ type: "text", text: "Part one." }]);
      expect(second.value?.metadata?.custom).toEqual({ edit: "writing" });
      senders[0]({ type: "done", text: "", aborted: true });
      await drain(out);
    });

    it("keeps the document when it changed during the answer", async () => {
      const doc = { text: "Old" };
      ai.promptAi.mockImplementationOnce(
        (_p: string, sessionId: string, request: AiPromptRequest, onEvent: (e: AiEvent) => void) => {
          ai.prompts.push({ sessionId, request });
          doc.text = "Old, and typed";
          onEvent({ type: "done", text: EDIT, aborted: false });
          return Promise.resolve();
        },
      );
      const { chat, replace } = documentChat(doc);
      const results = await run(chat, options([message("u1", "user", "Write")], "a1"));
      expect(replace).not.toHaveBeenCalled();
      expect(doc.text).toBe("Old, and typed");
      expect(results[results.length - 1].metadata?.custom).toEqual({ edit: "changed", document: "- [ ] Ship" });
    });

    it("keeps the answer when its document does not fit the editor", async () => {
      ai.script = [{ type: "delta", text: EDIT }, { type: "done", text: EDIT, aborted: false }];
      const { chat, replace } = documentChat({ text: "" });
      replace.mockImplementation(() => {
        throw new Error("Invalid content for node doc");
      });
      const results = await run(chat, options([message("u1", "user", "Write")], "a1"));
      const last = results[results.length - 1];
      expect(last.content).toEqual([{ type: "text", text: "Added them." }]);
      expect(last.metadata?.custom).toEqual({ edit: "failed", document: "- [ ] Ship" });
    });

    it("keeps the document when the answer stops", async () => {
      ai.script = [{ type: "delta", text: EDIT }, { type: "done", text: "", aborted: true }];
      const { chat, replace } = documentChat({ text: "" });
      await run(chat, options([message("u1", "user", "Write")], "a1"));
      expect(replace).not.toHaveBeenCalled();
    });

    it("edits only a document that goes with the turn", async () => {
      ai.script = [{ type: "delta", text: EDIT }, { type: "done", text: EDIT, aborted: false }];
      const { chat, replace } = documentChat({ text: "", included: false });
      const results = await run(chat, options([message("u1", "user", "Write")], "a1"));
      expect(ai.prompts[0].request.instruction).not.toContain("You can edit");
      expect(replace).not.toHaveBeenCalled();
      expect(results[results.length - 1].content).toEqual([{ type: "text", text: EDIT }]);
    });
  });

  it("asks for an AI tool when none is installed", async () => {
    const chat = createChatAdapter({
      getSettings: () => Promise.resolve({ provider: null, model: "", thinking: "" }),
      readContext: () => Promise.resolve({ notes: [] }),
    });
    await expect(run(chat, options([message("u1", "user", "Hi")], "a1"))).rejects.toThrow(/AI tool/);
  });
});
