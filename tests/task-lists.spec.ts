import { test as base, expect } from "@playwright/test";
import { Native } from "./native";

const test = base.extend<{ native: Native }>({
  native: async ({}, use) => {
    const native = new Native();
    await use(native);
    expect(native.unexpected).toEqual([]);
  },
});

test("a note with task lists keeps the text of its nested lists and of the blocks after them", async ({ page, native }) => {
  native.notesFolder = "/tmp/notes";
  native.notes = {
    tasks: "# Tasks\n\n- [ ] Plan\n  - Show **more**\n\n  Details\n\n## Next\n\nSome text\n",
  };
  await native.open(page, "/", "main");
  await page.getByText("tasks", { exact: true }).click();
  const editor = page.locator(".ProseMirror");
  await expect(editor.locator("h1")).toHaveText("Tasks");
  await expect(editor.locator("li li")).toHaveText("Show more");
  await expect(editor.locator("li li strong")).toHaveText("more");
  await expect(editor.getByText("Details", { exact: true })).toBeVisible();
  await expect(editor.locator("h2")).toHaveText("Next");
  await expect(editor.getByText("Some text", { exact: true })).toBeVisible();
});
