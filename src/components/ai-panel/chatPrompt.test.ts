import { describe, expect, it } from "vitest";
import { buildChatPrompt, continuesSession, type ChatTurn } from "./chatPrompt";
import { chatTitle } from "./chatThreadList";

describe("continuesSession", () => {
  const session = { provider: "pi" as const, tools: "write" as const, seen: ["u1", "a1"] };

  it("continues when the messages extend what the tool has seen", () => {
    expect(continuesSession(session, "pi", "write", ["u1", "a1", "u2"])).toBe(true);
  });

  it("starts again after an edit or a retry", () => {
    expect(continuesSession(session, "pi", "write", ["u1", "a1-retry", "u2"])).toBe(false);
    expect(continuesSession(session, "pi", "write", ["u1b"])).toBe(false);
  });

  it("continues a session without tools, and starts again when tools come", () => {
    const plain = { provider: "pi" as const, tools: undefined, seen: ["u1", "a1"] };
    expect(continuesSession(plain, "pi", undefined, ["u1", "a1", "u2"])).toBe(true);
    expect(continuesSession(plain, "pi", "read", ["u1", "a1", "u2"])).toBe(false);
  });

  it("starts again for another tool, other tool access, or without a session", () => {
    expect(continuesSession(session, "claude", "write", ["u1", "a1", "u2"])).toBe(false);
    expect(continuesSession(session, "pi", "read", ["u1", "a1", "u2"])).toBe(false);
    expect(continuesSession(undefined, "pi", "write", ["u1"])).toBe(false);
  });
});

describe("buildChatPrompt", () => {
  it("leaves out the path of a note without one", () => {
    const prompt = buildChatPrompt({ history: [], message: "Hi", notes: [{ title: "Untitled", path: "", content: "x" }] });
    expect(prompt).toBe('<note title="Untitled">\nx\n</note>\n\nHi');
  });

  it("lists mentioned folders as escaped paths", () => {
    const prompt = buildChatPrompt({ history: [], message: "Sum up", notes: [], folders: ["work", 'a"<b>'] });
    expect(prompt).toBe(
      "Folders the user points to. Read their notes with your tools when you need them; without file tools, say that you cannot read folders.\n" +
        '<folder path="work/" />\n<folder path="a&quot;&lt;b&gt;/" />\n\nSum up',
    );
  });

  it("sends only the message without context or history", () => {
    expect(buildChatPrompt({ history: [], message: "Hi", notes: [] })).toBe("Hi");
  });

  it("puts notes and the selection before the message", () => {
    const prompt = buildChatPrompt({
      history: [],
      message: "Shorter?",
      notes: [{ title: "Plan", path: "work/plan", content: "# Plan\n\nText" }],
      selection: { title: "Plan", text: "Text" },
    });
    expect(prompt).toBe(
      '<note title="Plan" path="work/plan">\n# Plan\n\nText\n</note>\n\n' +
        '<selection note="Plan">\nText\n</selection>\n\n' +
        "Shorter?",
    );
  });

  it("tells how to change a document that the answer can edit, before the message", () => {
    const prompt = buildChatPrompt({
      history: [],
      message: "Add the action items",
      notes: [{ title: "Untitled", path: "", content: "" }],
      editableDocument: "Untitled",
    });
    expect(prompt).toMatch(/^<note title="Untitled">\n\n<\/note>\n\nYou can edit the document "Untitled"/);
    expect(prompt).toContain("between a line <document> and a line </document>");
    expect(prompt.endsWith("\n\nAdd the action items")).toBe(true);
  });

  it("replays the earlier messages of a branch", () => {
    const history: ChatTurn[] = [
      { role: "user", text: "Hi" },
      { role: "assistant", text: "Hello" },
    ];
    expect(buildChatPrompt({ history, message: "And now?", notes: [] })).toBe(
      "Earlier messages of this chat:\n<transcript>\n<user>\nHi\n</user>\n" +
        "<assistant>\nHello\n</assistant>\n</transcript>\n\nAnd now?",
    );
  });

  it("shortens a long note and escapes quotes in attributes", () => {
    const prompt = buildChatPrompt({
      history: [],
      message: "Q",
      notes: [{ title: 'A "B"', path: "a", content: "x".repeat(30_000) }],
    });
    expect(prompt).toContain('title="A &quot;B&quot;"');
    expect(prompt).toContain("x".repeat(24_000) + "\n[…]\n</note>");
    expect(prompt).not.toContain("x".repeat(24_001));
  });
});

describe("chatTitle", () => {
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as never;

  it("is the first line of the first user message, shortened", () => {
    expect(chatTitle([user("Plan the week\nwith details")])).toBe("Plan the week");
    expect(chatTitle([user("x".repeat(80))])).toBe(`${"x".repeat(59)}…`);
  });

  it("falls back for an empty chat", () => {
    expect(chatTitle([])).toBe("New chat");
  });
});
