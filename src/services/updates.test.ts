import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadEvent, Update } from "@tauri-apps/plugin-updater";
import { checkForUpdate, installUpdate } from "./updates";

const native = vi.hoisted(() => ({ check: vi.fn(), invoke: vi.fn() }));

vi.mock("@tauri-apps/plugin-updater", () => ({ check: native.check }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke }));

beforeEach(() => {
  native.check.mockReset();
  native.invoke.mockReset();
  native.invoke.mockResolvedValue(null);
});

/** An update that sends `events` while it downloads, then fails with `error` when set. */
function update(events: DownloadEvent[], error?: Error) {
  return {
    version: "1.3.0",
    downloadAndInstall: vi.fn(async (onEvent: (event: DownloadEvent) => void) => {
      events.forEach(onEvent);
      if (error) throw error;
    }),
  } as unknown as Update;
}

describe("checkForUpdate", () => {
  it("gives the update when a newer version is available", async () => {
    const available = update([]);
    native.check.mockResolvedValue(available);

    expect(await checkForUpdate()).toEqual({ status: "available", update: available });
  });

  it("says the app is current when no newer version is available", async () => {
    native.check.mockResolvedValue(null);

    expect(await checkForUpdate()).toEqual({ status: "current" });
  });

  it("gives an error when the check fails, for example offline", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    native.check.mockRejectedValue(new Error("error sending request"));

    expect(await checkForUpdate()).toEqual({ status: "error" });
  });
});

describe("installUpdate", () => {
  it("reports the download progress in percent, then restarts the app", async () => {
    const progress: (number | null)[] = [];
    const available = update([
      { event: "Started", data: { contentLength: 200 } },
      { event: "Progress", data: { chunkLength: 50 } },
      { event: "Progress", data: { chunkLength: 150 } },
      { event: "Finished" },
    ]);

    await installUpdate(available, (percent) => progress.push(percent));

    expect(progress).toEqual([0, 25, 100]);
    expect(native.invoke).toHaveBeenCalledWith("restart_app");
  });

  it("reports no percent when the download size is not known", async () => {
    const progress: (number | null)[] = [];
    const available = update([
      { event: "Started", data: {} },
      { event: "Progress", data: { chunkLength: 50 } },
    ]);

    await installUpdate(available, (percent) => progress.push(percent));

    expect(progress).toEqual([null, null]);
  });

  it("does not restart the app when the install fails", async () => {
    const available = update([], new Error("signature mismatch"));

    await expect(installUpdate(available, () => {})).rejects.toThrow("signature mismatch");
    expect(native.invoke).not.toHaveBeenCalled();
  });
});
