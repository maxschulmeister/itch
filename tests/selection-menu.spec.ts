import { test as base, expect } from "@playwright/test";
import { Native, answer } from "./native";

const test = base.extend<{ native: Native }>({
  native: async ({}, use) => {
    const native = new Native();
    await use(native);
    expect(native.unexpected).toEqual([]);
  },
});

test("the selection menu shows for a keyboard selection, also for Select All", async ({ page, native }) => {
  await native.openLibrary(page);
  const editor = page.locator(".ProseMirror");
  const menu = page.getByRole("toolbar", { name: "Selection menu" });

  await editor.getByText("Ship the panel.").click();
  await expect(menu).toBeHidden();
  await page.keyboard.press("ControlOrMeta+a");
  await expect(menu).toBeVisible();

  // Improve works on all of the note.
  native.aiReplies.push(answer("Ship the panel now."));
  await menu.getByRole("button", { name: "Improve" }).first().click();
  await page.getByRole("menuitem", { name: "Fix spelling & grammar" }).click();
  await expect.poll(() => native.aiPrompts.length).toBe(1);
  // All of the note: the heading too.
  const request = JSON.stringify(native.aiPrompts[0].request);
  expect(request).toContain("# Plan");
  expect(request).toContain("Ship the panel.");
});
