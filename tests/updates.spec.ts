import { test as base, expect, type Page } from "@playwright/test";
import { Native } from "./native";

const test = base.extend<{ native: Native }>({
  native: async ({}, use) => {
    const native = new Native();
    await use(native);
    expect(native.unexpected).toEqual([]);
  },
});

// The library window checks for updates a few seconds after it starts.
const START_CHECK = { timeout: 10_000 };

async function checkInSettings(page: Page, native: Native) {
  await native.open(page, "/?mode=settings", "settings");
  await page.getByRole("navigation").getByRole("button", { name: /About/ }).click();
  await expect(page.getByText("You are currently using Itch v1.2.0")).toBeVisible();
  await page.getByRole("button", { name: "Check for Updates" }).click();
}

test("Library window offers a new version at start, installs it and restarts", async ({
  page,
  native,
}) => {
  native.updateVersion = "1.3.0";
  await native.open(page, "/", "main");

  await expect(page.getByText("Itch 1.3.0 is available")).toBeVisible(START_CHECK);
  await page.getByRole("button", { name: "Update and Restart" }).click();

  await expect.poll(() => native.count("restart_app")).toBe(1);
  expect(native.count("plugin:updater|download_and_install")).toBe(1);
});

test("Library window shows no message at start when Itch is up to date or offline", async ({
  page,
  native,
}) => {
  native.updateCheckError = "error sending request";
  await native.open(page, "/", "main");

  await expect.poll(() => native.count("plugin:updater|check"), START_CHECK).toBe(1);
  await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
});

test("Settings says when Itch is up to date", async ({ page, native }) => {
  await checkInSettings(page, native);

  await expect(page.getByText("Itch is up to date")).toBeVisible();
});

test("Settings says when it cannot check for updates", async ({ page, native }) => {
  native.updateCheckError = "error sending request";

  await checkInSettings(page, native);

  await expect(page.getByText("Could not check for updates. Try again later.")).toBeVisible();
});

test("Settings offers a new version; a failed install does not restart", async ({
  page,
  native,
}) => {
  native.updateVersion = "1.3.0";
  native.updateInstallError = "signature mismatch";

  await checkInSettings(page, native);
  await expect(page.getByText("Itch 1.3.0 is available")).toBeVisible();
  await page.getByRole("button", { name: "Update and Restart" }).click();

  await expect(page.getByText("Could not install the update. Try again later.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Update and Restart" })).toBeEnabled();
  expect(native.count("restart_app")).toBe(0);
});
