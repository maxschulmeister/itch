import { invoke } from "@tauri-apps/api/core";
import { check, type Update } from "@tauri-apps/plugin-updater";

export type UpdateCheck =
  | { status: "available"; update: Update }
  | { status: "current" }
  | { status: "error" };

/** Asks the update feed (the latest published GitHub release) for a newer version. */
export async function checkForUpdate(): Promise<UpdateCheck> {
  try {
    const update = await check();
    return update ? { status: "available", update } : { status: "current" };
  } catch (err) {
    console.error("Update check failed:", err);
    return { status: "error" };
  }
}

/**
 * Downloads and installs `update`, then restarts the app. `onProgress` gets the
 * download progress in percent, or null when the size is not known.
 * On Windows the installer closes and restarts the app itself.
 */
export async function installUpdate(
  update: Update,
  onProgress: (percent: number | null) => void,
): Promise<void> {
  let total: number | undefined;
  let received = 0;
  await update.downloadAndInstall((event) => {
    if (event.event === "Started") total = event.data.contentLength;
    else if (event.event === "Progress") received += event.data.chunkLength;
    else return;
    onProgress(total ? Math.round((received / total) * 100) : null);
  });
  await restartApp();
}

/**
 * Quits like the Quit menu item, then starts the app again. The quit stops
 * when the user keeps an unsaved file open.
 */
export function restartApp(): Promise<void> {
  return invoke("restart_app");
}
