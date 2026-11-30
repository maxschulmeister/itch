import { test as base, expect } from "@playwright/test";
import { Native } from "./native";

const test = base.extend<{ native: Native }>({
  native: async ({}, use) => {
    const native = new Native();
    await use(native);
    expect(native.unexpected).toEqual([]);
  },
});

test("the selection menu shows for a keyboard selection, also for Select All", async ({ page, native }) => {
  native.notesFolder = "/tmp/notes";
  native.notes = { plan: "# Plan\n\nShip the panel." };
  await native.open(page, "/", "main");
  await page.getByText("Ship the panel.").click();
  const editor = page.locator(".ProseMirror");
  await expect(editor).toContainText("Ship the panel.");
  const menu = page.getByRole("toolbar", { name: "Selection menu" });

  await editor.getByText("Ship the panel.").click();
  await expect(menu).toBeHidden();
  await page.keyboard.press("ControlOrMeta+a");
  await expect(menu).toBeVisible();

  // Improve works on all of the note.
  native.aiReplies.push([
    { type: "delta", text: "Ship the panel now." },
    { type: "done", text: "Ship the panel now.", aborted: false },
  ]);
  await menu.getByRole("button", { name: "Improve" }).first().click();
  await page.getByRole("menuitem", { name: "Fix spelling & grammar" }).click();
  await expect.poll(() => native.aiPrompts.length).toBe(1);
  expect(JSON.stringify(native.aiPrompts[0].request)).toContain("Ship the panel.");
});
