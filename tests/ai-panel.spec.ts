import { test as base, expect, type Page } from "@playwright/test";
import { FILE_PATH, FILE_TEXT, Native, answer } from "./native";

const test = base.extend<{ native: Native }>({
  native: async ({}, use) => {
    const native = new Native();
    await use(native);
    expect(native.unexpected).toEqual([]);
  },
});

async function openPanel(page: Page) {
  await page.getByRole("button", { name: /^Ask AI/ }).click();
  const panel = page.getByRole("complementary", { name: "AI chat" });
  await expect(panel.getByRole("combobox", { name: "Message" })).toBeVisible();
  return panel;
}

test("the top bar button opens the chat, and a chat turn sends the open note", async ({ page, native }) => {
  await native.openLibrary(page);
  const panel = await openPanel(page);
  native.aiReplies.push(answer("The plan is to ship the panel."));

  await panel.getByRole("combobox", { name: "Message" }).fill("Summarize");
  await page.keyboard.press("Enter");

  await expect(panel.getByText("The plan is to ship the panel.")).toBeVisible();
  expect(native.aiPrompts).toHaveLength(1);
  const { request } = native.aiPrompts[0];
  expect(request.kind).toBe("chat");
  expect(request.instruction).toContain('<note title="plan" path="plan.md">');
  expect(request.instruction).toContain("Ship the panel.");
  expect(request.instruction.endsWith("Summarize")).toBe(true);
  // The chat and both messages are stored, with a title from the message.
  await expect.poll(() => native.chats.get("chat1")?.messages.length).toBe(2);
  await expect.poll(() => native.chats.get("chat1")?.chat.title).toBe("Summarize");
});

test("a follow-up continues the session, and a retry starts a new one with the transcript", async ({ page, native }) => {
  await native.openLibrary(page);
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
  await native.openLibrary(page);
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
  await native.openLibrary(page);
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
  await native.openLibrary(page);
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
  expect(instruction).not.toContain('path="plan.md"');
  expect(instruction).toContain('<note title="ideas" path="ideas.md">\n# Ideas\n\nMore tests.\n</note>');
});

test("a [[ mention can name a folder: the prompt gets its path, not its notes", async ({ page, native }) => {
  native.notesFolder = "/tmp/notes";
  native.notes = {
    plan: "# Plan\n\nShip the panel.",
    "work/q4": "# Q4\n\nSecret numbers.",
    ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}/note`, "x"])),
  };
  await native.open(page, "/", "main");
  await page.getByText("Ship the panel.").click();
  const panel = await openPanel(page);
  const input = panel.getByRole("combobox", { name: "Message" });
  native.aiReplies.push(answer("Ok."), answer("Again."), answer("Done."));

  // `[[` alone lists notes only; folders take at most half of the list.
  await input.fill("[[");
  await expect(panel.getByRole("option", { name: "plan" })).toBeVisible();
  await expect(panel.getByRole("option", { name: /\(folder\)/ })).toHaveCount(0);
  await input.fill("[[f");
  await expect(panel.getByRole("option", { name: /\(folder\)/ })).toHaveCount(4);
  await expect(panel.getByRole("listbox", { name: "Notes and folders" }).getByRole("option")).toHaveCount(8);

  // Folders come first: the keyboard picks `work/`.
  await input.fill("Sum up [[work/");
  await expect(panel.getByRole("option").first()).toHaveAccessibleName("work/ (folder)");
  await page.keyboard.press("Enter");
  await expect(input).toHaveValue("Sum up ");
  const remove = panel.getByRole("button", { name: "Remove folder work/", exact: true });
  await expect(remove).toBeVisible();
  await page.keyboard.press("Enter");

  await expect(panel.getByText("Ok.")).toBeVisible();
  const { instruction } = native.aiPrompts[0].request;
  expect(instruction).toContain('<folder path="work/" />');
  expect(instruction).not.toContain("Secret numbers.");

  // The folder stays for the next turn, until the user removes it.
  await input.fill("More");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Again.")).toBeVisible();
  expect(native.aiPrompts[1].request.instruction).toContain('<folder path="work/" />');
  await remove.click();
  await input.fill("Last");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Done.")).toBeVisible();
  expect(native.aiPrompts[2].request.instruction).not.toContain("<folder");
});

test("Replace puts the answer in place of the selection", async ({ page, native }) => {
  await native.openLibrary(page);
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
  await native.openLibrary(page);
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
  await native.openLibrary(page);
  const panel = await openPanel(page);
  native.aiReplies.push(answer("Added line."));

  await panel.getByRole("combobox", { name: "Message" }).fill("Write a line");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Added line.")).toBeVisible();
  await panel.getByRole("button", { name: "Insert at the cursor" }).click();

  await expect(page.locator(".ProseMirror")).toContainText("Added line.");
});

const A = "a".repeat(40);
const B = "b".repeat(40);

test("each turn saves the open note, then a checkpoint, then sends the prompt", async ({ page, native }) => {
  await native.openLibrary(page);
  native.checkpoints = [A];
  const panel = await openPanel(page);
  await page.locator(".ProseMirror").getByText("Ship the panel.").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Soon.");
  native.aiReplies.push(answer("Ok."));
  await panel.getByRole("combobox", { name: "Message" }).fill("Check");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Ok.")).toBeVisible();

  const save = native.calls.lastIndexOf("save_note");
  const checkpoint = native.calls.indexOf("ai_checkpoint_create");
  expect(save).toBeGreaterThanOrEqual(0);
  expect(save).toBeLessThan(checkpoint);
  expect(checkpoint).toBeLessThan(native.calls.indexOf("ai_prompt"));
  expect(native.notes.plan).toContain("Soon.");
});

test("Restore asks first, saves a checkpoint for Undo, and Undo restores it", async ({ page, native }) => {
  await native.openLibrary(page);
  native.checkpoints = [A, B];
  native.changedFiles = [
    { path: "plan.md", status: "modified", added: 1, removed: 1 },
    { path: "new.md", status: "added", added: 2, removed: 0 },
  ];
  const panel = await openPanel(page);
  native.aiReplies.push(answer("Edited the plan."));
  await panel.getByRole("combobox", { name: "Message" }).fill("Edit");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Edited the plan.")).toBeVisible();
  const reads = native.count("read_note");

  await panel.getByRole("button", { name: "Restore the files from before this answer" }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("2 files change, and 1 new file is deleted");
  await dialog.getByRole("button", { name: "Restore" }).click();

  await expect.poll(() => native.restores).toEqual([A]);
  await expect.poll(() => native.count("read_note")).toBeGreaterThan(reads);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => native.restores).toEqual([A, B]);
});

test("a failed checkpoint shows an error, and the turn runs without Restore", async ({ page, native }) => {
  await native.openLibrary(page);
  native.checkpointError = "disk full";
  const panel = await openPanel(page);
  native.aiReplies.push(answer("Still here."));
  await panel.getByRole("combobox", { name: "Message" }).fill("Hi");
  await page.keyboard.press("Enter");

  await expect(panel.getByText("Still here.")).toBeVisible();
  await expect(page.getByText(/Could not save a checkpoint/)).toBeVisible();
  await expect(panel.getByRole("button", { name: /Restore the files/ })).toHaveCount(0);
});

test("the changed files since the chat started show with their diff", async ({ page, native }) => {
  await native.openLibrary(page);
  native.checkpoints = [A];
  native.changedFiles = [{ path: "plan.md", status: "modified", added: 1, removed: 1 }];
  native.diffText = "diff --git a/plan.md b/plan.md\n--- a/plan.md\n+++ b/plan.md\n@@ -1 +1 @@\n-Ship the panel.\n+Ship it now.\n";
  const panel = await openPanel(page);
  native.aiReplies.push(answer("Done."));
  await panel.getByRole("combobox", { name: "Message" }).fill("Edit");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Done.")).toBeVisible();

  await panel.getByRole("button", { name: "1 file changed since this chat started" }).click();
  await panel.getByRole("button", { name: /plan\.md/ }).click();

  await expect(panel.getByText("+Ship it now.")).toBeVisible();
  await expect(panel.getByText("-Ship the panel.")).toBeVisible();
  await expect(panel.getByText("+++ b/plan.md")).toHaveCount(0);
});

test("tools may change files only with a checkpoint, and tool calls show as lines", async ({ page, native }) => {
  await native.openLibrary(page);
  native.checkpoints = [A];
  const panel = await openPanel(page);
  native.aiReplies.push(
    [
      { type: "delta", text: "Reading. " },
      { type: "toolCall", id: "t1", name: "read", input: { path: "/tmp/notes/plan.md" } },
      { type: "toolResult", id: "t1", output: "# Plan\n\nShip the panel.", isError: false },
      { type: "toolCall", id: "t2", name: "edit", input: { path: "/tmp/notes/plan.md" } },
      { type: "toolResult", id: "t2", output: "denied", isError: true },
      { type: "delta", text: "I could not edit it." },
      { type: "done", text: "I could not edit it.", aborted: false },
    ],
    answer("Read only."),
  );
  await panel.getByRole("combobox", { name: "Message" }).fill("Edit the plan");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("I could not edit it.")).toBeVisible();

  expect(native.aiPrompts[0].request.tools).toBe("write");
  await expect(panel.getByText("Reading.")).toBeVisible();
  const read = panel.getByRole("button", { name: /read plan\.md/ });
  await expect(panel.getByRole("button", { name: /edit plan\.md failed/ })).toBeVisible();
  await read.click();
  await expect(panel.getByText("Ship the panel.", { exact: false }).last()).toBeVisible();

  // No checkpoint for the next turn: read-only tools.
  await panel.getByRole("combobox", { name: "Message" }).fill("Again");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Read only.")).toBeVisible();
  expect(native.aiPrompts[1].request.tools).toBe("read");
});

test("without checkpoints there is no restore and no changed files", async ({ page, native }) => {
  await native.openLibrary(page);
  const panel = await openPanel(page);
  native.aiReplies.push(answer("Plain."));
  await panel.getByRole("combobox", { name: "Message" }).fill("Hi");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Plain.")).toBeVisible();

  await expect(panel.getByRole("button", { name: /Restore the files/ })).toHaveCount(0);
  await expect(panel.getByText(/since this chat started/)).toHaveCount(0);
});

test("stored chats are listed after a reload and open with their messages", async ({ page, native }) => {
  await native.openLibrary(page);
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

test("the file window has the chat too: about its file, without tools", async ({ page, native }) => {
  await page.addInitScript(() => localStorage.setItem("itch.aiPanel.open", "true"));
  await native.openFileWindow(page);
  const editor = page.locator(".ProseMirror");
  const panel = page.getByRole("complementary", { name: "AI chat" });
  // The library remembers the open panel; a file window starts closed.
  await expect(panel).toBeHidden();
  await page.keyboard.press("ControlOrMeta+Shift+J");
  await expect(panel).toBeVisible();
  await page.keyboard.press("ControlOrMeta+Shift+J");
  await expect(panel).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem("itch.aiPanel.open"))).toBe("true");

  await page.getByRole("button", { name: /^Ask AI/ }).click();
  const input = panel.getByRole("textbox", { name: "Message" });
  await expect(input).toBeFocused();
  // No notes to mention.
  await input.fill("[[No");
  await expect(panel.getByRole("listbox")).toHaveCount(0);
  native.aiReplies.push(answer("# Note\n\nA shorter text."));

  await input.fill("Make it shorter");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("A shorter text.")).toBeVisible();

  const { request } = native.aiPrompts[0];
  expect(request.kind).toBe("chat");
  expect(request.tools).toBeUndefined();
  expect(request.instruction).toContain(`<note title="Note" path="${FILE_PATH}">`);
  expect(request.instruction).toContain(FILE_TEXT);
  expect(native.count("ai_checkpoint_create")).toBe(0);

  // Without a selection, the answer can replace the whole document; Cmd+Z undoes it.
  await panel.getByRole("button", { name: "Replace the whole document" }).click();
  await expect(editor).toContainText("A shorter text.");
  await expect(editor).not.toContainText(FILE_TEXT);
  await expect(editor).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).toContainText(FILE_TEXT);
  // With a selection, it replaces the selection.
  await editor.getByText(FILE_TEXT).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+Home");
  await expect(panel.getByRole("button", { name: "Replace the selection" })).toBeEnabled();
  await expect(panel.getByRole("button", { name: "Replace the whole document" })).toHaveCount(0);

  // A new chat keeps the old one in the chat list.
  await panel.getByRole("button", { name: "New chat" }).click();
  await expect(panel.getByText("A shorter text.")).toHaveCount(0);
  await expect(panel.getByText("Ask about this file or a selection.")).toBeVisible();
  await panel.getByRole("button", { name: "Show chats" }).click();
  await panel.getByRole("button", { name: "Make it shorter" }).click();
  await expect(panel.getByRole("heading", { name: "Make it shorter" })).toBeVisible();
  await expect(panel.getByText("A shorter text.")).toBeVisible();

  // The chats belong to the file: they are there when the file opens again.
  expect([...native.chats.values()].map((entry) => entry.file)).toEqual([FILE_PATH]);
  await page.reload();
  await page.getByRole("button", { name: /^Ask AI/ }).click();
  await panel.getByRole("button", { name: "Show chats" }).click();
  await panel.getByRole("button", { name: "Make it shorter" }).click();
  await expect(panel.getByText("A shorter text.")).toBeVisible();
});

test("a selected item without text, such as a rule, is a selection too", async ({ page, native }) => {
  native.file.content = `# Note\n\n${FILE_TEXT}\n\n---\n`;
  await native.openFileWindow(page);
  await page.getByRole("button", { name: /^Ask AI/ }).click();
  const panel = page.getByRole("complementary", { name: "AI chat" });
  native.aiReplies.push(answer("Ok."));
  await panel.getByRole("textbox", { name: "Message" }).fill("What is this?");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Ok.")).toBeVisible();

  await page.locator(".ProseMirror hr").click();
  await expect(panel.getByRole("button", { name: "Do not send the selection" })).toBeVisible();
  await expect(panel.getByText("Selected item", { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Replace the selection" })).toBeEnabled();
  await expect(panel.getByRole("button", { name: "Replace the whole document" })).toHaveCount(0);

  // The next turn sends the selected item.
  native.aiReplies.push(answer("A rule."));
  await panel.getByRole("textbox", { name: "Message" }).fill("And this?");
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel.getByText("A rule.")).toBeVisible();
  expect(native.aiPrompts[1].request.instruction).toContain('<selection note="Note">\n---\n</selection>');
});

test("an untitled file waits with Save until the AI answer ends", async ({ page, native }) => {
  native.pathToSave = "/tmp/Ideas.md";
  await native.openUntitledWindow(page);
  await page.locator(".ProseMirror").click();
  await page.keyboard.type("# Ideas");
  await page.getByRole("button", { name: /^Ask AI/ }).click();
  const panel = page.getByRole("complementary", { name: "AI chat" });
  native.aiReplies.push([{ type: "delta", text: "Partial" }]);
  await panel.getByRole("textbox", { name: "Message" }).fill("Long task");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Partial")).toBeVisible();

  // The save would move the chats while the answer still writes them.
  await page.keyboard.press("ControlOrMeta+S");
  await expect(page.getByText("Wait until the AI answer ends, or stop it, then save.")).toBeVisible();
  expect(native.count("save_untitled_file")).toBe(0);

  await panel.getByRole("button", { name: "Stop" }).click();
  await expect(panel.getByRole("button", { name: "Send", exact: true })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+S");
  await expect.poll(() => native.count("save_untitled_file")).toBe(1);
});

test("in a file window, the answer writes into the document, also when it is untitled", async ({ page, native }) => {
  await native.openUntitledWindow(page);
  const editor = page.locator(".ProseMirror");
  await page.getByRole("button", { name: /^Ask AI/ }).click();
  const panel = page.getByRole("complementary", { name: "AI chat" });
  // A task item with a plain list in it, as models often write.
  native.aiReplies.push(
    answer(
      'Added the action items.\n<document>\n# Actions\n\n- [ ] Ship the release\n  - Show "+N more"\n\n## Later\n\n- [ ] Plan\n</document>',
    ),
  );
  await panel.getByRole("textbox", { name: "Message" }).fill("Action items: we ship the release");
  await page.keyboard.press("Enter");

  await expect(panel.getByText("Updated the document.")).toBeVisible();
  await expect(editor).toContainText("Ship the release");
  await expect(editor.locator("li li")).toHaveText('Show "+N more"');
  // A heading after a task list keeps its text.
  await expect(editor.locator("h2")).toHaveText("Later");
  // The chat shows the answer without the new document.
  await expect(panel.getByText("Added the action items.")).toBeVisible();
  await expect(panel.getByText("Ship the release", { exact: true })).toHaveCount(0);
  expect(native.aiPrompts[0].request.instruction).toContain("You can edit the document");
  expect(native.aiPrompts[0].request.tools).toBeUndefined();

  // One undo step.
  await editor.click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(editor).not.toContainText("Ship the release");
});

test("typing during the answer keeps the user's text, and Apply uses the answer", async ({ page, native }) => {
  await native.openFileWindow(page);
  const editor = page.locator(".ProseMirror");
  await page.getByRole("button", { name: /^Ask AI/ }).click();
  const panel = page.getByRole("complementary", { name: "AI chat" });
  native.aiReplies.push([{ type: "delta", text: "Made it shorter.\n<document>\n# Note\n\nShort" }]);
  await panel.getByRole("textbox", { name: "Message" }).fill("Make it shorter");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Writing the document…")).toBeVisible();

  await editor.getByText(FILE_TEXT).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Typed.");
  native.continueAnswer(page, [
    { type: "delta", text: " text.\n</document>" },
    { type: "done", text: "", aborted: false },
  ]);
  await expect(panel.getByText("You changed the document during the answer, so it kept your version.")).toBeVisible();
  await expect(editor).toContainText(`${FILE_TEXT} Typed.`);

  // In the Markdown source view, Apply does nothing: leaving the view would undo it.
  await page.keyboard.press("ControlOrMeta+Shift+M");
  await expect(editor).toBeHidden();
  await panel.getByRole("button", { name: "Apply", exact: true }).click();
  // Longer than the save delay: a hidden change would be saved by now.
  await page.waitForTimeout(800);
  expect(native.file.content).not.toContain("Short text.");
  await page.keyboard.press("ControlOrMeta+Shift+M");
  await expect(editor).toContainText(`${FILE_TEXT} Typed.`);

  await panel.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(editor).toContainText("Short text.");
  await expect(editor).not.toContainText("Typed.");
  await expect(editor).toBeFocused();
});

test("the chat sees an open Outline document, and its answer can replace it", async ({ page, native }) => {
  native.outline = { title: "Roadmap", text: "Ship the outline panel." };
  await native.openLibrary(page);
  await page.getByText("Team", { exact: true }).click();
  await page.getByText("Handbook").click();
  await page.getByText("Roadmap").click();
  const editor = page.locator(".ProseMirror");
  await expect(editor).toContainText("Ship the outline panel.");
  const panel = await openPanel(page);
  await expect(panel.getByRole("button", { name: "Do not send Roadmap" })).toBeVisible();
  native.aiReplies.push(answer("Ship it in May."));

  await panel.getByRole("combobox", { name: "Message" }).fill("Make it concrete");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Ship it in May.")).toBeVisible();
  const { instruction } = native.aiPrompts[0].request;
  // The editor shows the title of an Outline document as its first heading.
  expect(instruction).toContain('<note title="Roadmap" source="Outline">\n# Roadmap\n\nShip the outline panel.\n</note>');

  // The agent cannot change an Outline document: the answer can replace it.
  await panel.getByRole("button", { name: "Replace the whole document" }).click();
  await expect(editor).toContainText("Ship it in May.");
  await expect(editor).not.toContainText("Ship the outline panel.");
});

test("without a notes folder, the chat sees an open Outline document, without tools", async ({ page, native }) => {
  native.outline = { title: "Roadmap", text: "Ship the outline panel." };
  await native.open(page, "/", "main");
  await page.getByText("Team", { exact: true }).click();
  await page.getByText("Handbook").click();
  await page.getByText("Roadmap").click();
  const editor = page.locator(".ProseMirror");
  await expect(editor).toContainText("Ship the outline panel.");
  await page.getByRole("button", { name: /^Ask AI/ }).click();
  const panel = page.getByRole("complementary", { name: "AI chat" });
  // No notes to mention.
  const input = panel.getByRole("textbox", { name: "Message" });
  await expect(panel.getByRole("button", { name: "Do not send Roadmap" })).toBeVisible();
  native.aiReplies.push(answer("Ship it in May."));

  await input.fill("Make it concrete");
  await page.keyboard.press("Enter");
  await expect(panel.getByText("Ship it in May.")).toBeVisible();
  const { request } = native.aiPrompts[0];
  expect(request.instruction).toContain('<note title="Roadmap" source="Outline">');
  // No folder for the AI tools and the checkpoints.
  expect(request.tools ?? null).toBeNull();
  expect(native.count("ai_checkpoint_create")).toBe(0);
  await expect.poll(() => native.chats.get("chat1")?.messages.length).toBe(2);

  await panel.getByRole("button", { name: "Replace the whole document" }).click();
  await expect(editor).toContainText("Ship it in May.");
});
