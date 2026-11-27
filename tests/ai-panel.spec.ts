import { test as base, expect, type Page } from "@playwright/test";
import { Native } from "./native";

const test = base.extend<{ native: Native }>({
  native: async ({}, use) => {
    const native = new Native();
    await use(native);
    expect(native.unexpected).toEqual([]);
  },
});

function answer(text: string) {
  return [
    { type: "reasoning", text: "Let me read it." },
    { type: "delta", text },
    { type: "done", text, aborted: false },
  ];
}

async function openLibrary(page: Page, native: Native) {
  native.notesFolder = "/tmp/notes";
  native.notes = { plan: "# Plan\n\nShip the panel.", ideas: "# Ideas\n\nMore tests." };
  await native.open(page, "/", "main");
  await page.getByText("Ship the panel.").click();
  await expect(page.locator(".ProseMirror")).toContainText("Ship the panel.");
}

async function openPanel(page: Page) {
  await page.getByRole("button", { name: /^Ask AI/ }).click();
  const panel = page.getByRole("complementary", { name: "AI chat" });
  await expect(panel.getByRole("combobox", { name: "Message" })).toBeVisible();
  return panel;
}

test("the top bar button opens the chat, and a chat turn sends the open note", async ({ page, native }) => {
  await openLibrary(page, native);
  const panel = await openPanel(page);
  native.aiReplies.push(answer("The plan is to ship the panel."));

  await panel.getByRole("combobox", { name: "Message" }).fill("Summarize");
  await page.keyboard.press("Enter");

  await expect(panel.getByText("The plan is to ship the panel.")).toBeVisible();
  expect(native.aiPrompts).toHaveLength(1);
  const { request } = native.aiPrompts[0];
  expect(request.kind).toBe("chat");
  expect(request.instruction).toContain('<note title="plan" path="plan">');
  expect(request.instruction).toContain("Ship the panel.");
  expect(request.instruction.endsWith("Summarize")).toBe(true);
  // The chat and both messages are stored, with a title from the message.
  await expect.poll(() => native.chats.get("chat1")?.messages.length).toBe(2);
  await expect.poll(() => native.chats.get("chat1")?.chat.title).toBe("Summarize");
});

test("a follow-up continues the session, and a retry starts a new one with the transcript", async ({ page, native }) => {
  await openLibrary(page, native);
  const panel = await openPanel(page);
  const input = panel.getByRole("combobox", { name: "Message" });
  native.aiReplies.push(answer("First answer."), answer("Second answer."), answer("Second, again."));

  await input.fill("One");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("First answer.")).toBeVisible();
  await input.fill("Two");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Second answer.")).toBeVisible();

  expect(native.aiPrompts[1].sessionId).toBe(native.aiPrompts[0].sessionId);
  expect(native.aiPrompts[1].request.instruction).not.toContain("<transcript>");

  await panel.getByRole("button", { name: "Try again" }).last().click();
  await expect(panel.getByText("Second, again.")).toBeVisible();
  expect(native.aiPrompts[2].sessionId).not.toBe(native.aiPrompts[0].sessionId);
  expect(native.aiPrompts[2].request.instruction).toContain(
    "<user>\nOne\n</user>\n<assistant>\nFirst answer.\n</assistant>",
  );
  expect(native.calls).toContain("ai_close");
  expect(native.aiCloses).toContain(native.aiPrompts[0].sessionId);
});

test("Stop ends the answer, and the next message starts again with the transcript", async ({ page, native }) => {
  await openLibrary(page, native);
  const panel = await openPanel(page);
  const input = panel.getByRole("combobox", { name: "Message" });
  native.aiReplies.push([{ type: "delta", text: "Partial" }], answer("Full answer."));

  await input.fill("Long task");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Partial")).toBeVisible();
  await panel.getByRole("button", { name: "Stop" }).click();

  await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  expect(native.calls).toContain("ai_abort");
  await input.fill("Again");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Full answer.")).toBeVisible();
  expect(native.aiPrompts[1].sessionId).not.toBe(native.aiPrompts[0].sessionId);
  expect(native.aiPrompts[1].request.instruction).toContain("<user>\nLong task\n</user>");
});

test("editing a message starts a new branch in a new session", async ({ page, native }) => {
  await openLibrary(page, native);
  const panel = await openPanel(page);
  native.aiReplies.push(answer("About one."), answer("About uno."));
  await panel.getByRole("combobox", { name: "Message" }).fill("One");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("About one.")).toBeVisible();

  await panel.getByText("One", { exact: true }).last().hover();
  await panel.getByRole("button", { name: "Edit" }).click();
  const editor = panel.getByRole("textbox").first();
  await editor.fill("Uno");
  await panel.getByRole("button", { name: "Send", exact: true }).first().click();

  await expect(panel.getByText("About uno.")).toBeVisible();
  expect(native.aiPrompts[1].sessionId).not.toBe(native.aiPrompts[0].sessionId);
  expect(native.aiPrompts[1].request.instruction.endsWith("Uno")).toBe(true);
  await expect(panel.getByText("2 / 2")).toBeVisible();
});

test("a removed note badge and a [[ mention change the context", async ({ page, native }) => {
  await openLibrary(page, native);
  const panel = await openPanel(page);
  const input = panel.getByRole("combobox", { name: "Message" });
  native.aiReplies.push(answer("Ok."));

  await panel.getByRole("button", { name: "Do not send plan" }).click();
  await input.fill("Compare [[ide");
  await panel.getByRole("option", { name: "ideas" }).click();
  await expect(input).toHaveValue("Compare ");
  await page.keyboard.press("Enter");

  await expect(panel.getByText("Ok.")).toBeVisible();
  const { instruction } = native.aiPrompts[0].request;
  expect(instruction).not.toContain('path="plan"');
  expect(instruction).toContain('<note title="ideas" path="ideas">\n# Ideas\n\nMore tests.\n</note>');
});

test("Replace puts the answer in place of the selection", async ({ page, native }) => {
  await openLibrary(page, native);
  const panel = await openPanel(page);
  native.aiReplies.push(answer("Ship it now."));
  await page.locator(".ProseMirror").getByText("Ship the panel.").click({ clickCount: 3 });
  await expect(panel.getByText("“Ship the panel.”")).toBeVisible();

  await panel.getByRole("combobox", { name: "Message" }).fill("Shorter");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Ship it now.")).toBeVisible();
  expect(native.aiPrompts[0].request.instruction).toContain('<selection note="plan">\nShip the panel.\n</selection>');
  await panel.getByRole("button", { name: "Replace the selection" }).click();

  await expect(page.locator(".ProseMirror")).toContainText("Ship it now.");
  await expect(page.locator(".ProseMirror")).not.toContainText("Ship the panel.");
});

test("deleting a chat removes it and stops its tool", async ({ page, native }) => {
  await openLibrary(page, native);
  const panel = await openPanel(page);
  native.aiReplies.push(answer("Bye."));
  await panel.getByRole("combobox", { name: "Message" }).fill("Temp");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Bye.")).toBeVisible();

  await panel.getByRole("button", { name: "Show chats" }).click();
  await panel.getByRole("button", { name: "Temp" }).hover();
  await panel.getByRole("button", { name: "Delete chat" }).click();

  await expect.poll(() => native.chats.size).toBe(0);
  expect(native.aiCloses).toContain(native.aiPrompts[0].sessionId);
});

test("Insert puts the answer at the cursor of the note", async ({ page, native }) => {
  await openLibrary(page, native);
  const panel = await openPanel(page);
  native.aiReplies.push(answer("Added line."));

  await panel.getByRole("combobox", { name: "Message" }).fill("Write a line");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Added line.")).toBeVisible();
  await panel.getByRole("button", { name: "Insert at the cursor" }).click();

  await expect(page.locator(".ProseMirror")).toContainText("Added line.");
});

test("stored chats are listed after a reload and open with their messages", async ({ page, native }) => {
  await openLibrary(page, native);
  let panel = await openPanel(page);
  native.aiReplies.push(answer("Stored answer."));
  await panel.getByRole("combobox", { name: "Message" }).fill("Remember this");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Stored answer.")).toBeVisible();
  await expect.poll(() => native.chats.get("chat1")?.messages.length).toBe(2);

  await page.reload();
  panel = page.getByRole("complementary", { name: "AI chat" });
  await panel.getByRole("button", { name: "Show chats" }).click();
  await panel.getByRole("button", { name: "Remember this" }).click();

  await expect(panel.getByText("Stored answer.")).toBeVisible();
});
