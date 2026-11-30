import { useState } from "react";
import { toast } from "sonner";
import type { Update } from "@tauri-apps/plugin-updater";
import { checkForUpdate, installUpdate, restartApp } from "../../services/updates";
import { Button } from "../ui";

/**
 * Checks for a new version and offers it in a toast. `manual`: also tell the
 * user when Itch is up to date or when the check fails.
 */
export async function offerUpdate(manual: boolean) {
  const result = await checkForUpdate();
  if (result.status === "available") {
    toast(<UpdateToast update={result.update} />, {
      id: "update",
      duration: Infinity,
      closeButton: true,
    });
  } else if (manual && result.status === "current") {
    toast.success("Itch is up to date");
  } else if (manual) {
    toast.error("Could not check for updates. Try again later.");
  }
}

function UpdateToast({ update }: { update: Update }) {
  // Null: not started. Else the text of the disabled button.
  const [progress, setProgress] = useState<string | null>(null);
  const [installed, setInstalled] = useState(false);

  const handleUpdate = async () => {
    setProgress("Downloading…");
    try {
      await installUpdate(update, (percent) =>
        setProgress(
          percent === null
            ? "Downloading…"
            : percent < 100
              ? `Downloading… ${percent}%`
              : "Installing…",
        ),
      );
      // The app restarts now. It stays open when the user keeps an unsaved file.
      setInstalled(true);
    } catch (err) {
      console.error("Update failed:", err);
      toast.error("Could not install the update. Try again later.");
    }
    setProgress(null);
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="font-medium text-sm">
        Itch {update.version} is {installed ? "installed" : "available"}
      </div>
      <Button
        onClick={installed ? restartApp : handleUpdate}
        disabled={progress !== null}
        variant="primary"
        size="sm"
        className="self-start"
      >
        {progress ?? (installed ? "Restart" : "Update and Restart")}
      </Button>
    </div>
  );
}
