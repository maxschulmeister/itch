import { useEffect, useRef, useState } from "react";
import { useAuiState } from "@assistant-ui/react";
import { cn } from "../../lib/utils";
import { checkpointChanges, checkpointDiff, type FileChange } from "../../services/checkpoints";
import { ChevronRightIcon } from "../icons";
import { messageCheckpoint } from "./chatPrompt";
import { usePanel } from "./panelContext";

/** The checkpoint of the first answer of the open chat branch. */
function useFirstCheckpoint(): string | null {
  return useAuiState((s) => {
    for (const message of s.thread.messages) {
      const checkpoint = messageCheckpoint(message);
      if (checkpoint) return checkpoint;
    }
    return null;
  });
}

const STATUS_LABEL: Record<FileChange["status"], string> = {
  added: "added",
  modified: "changed",
  deleted: "deleted",
};

/** The files that changed since the chat started, with a diff for each file. */
export function ChangedFiles() {
  const checkpoint = useFirstCheckpoint();
  // Another chat or branch starts with a new, closed list.
  return checkpoint ? <ChangedFilesList key={checkpoint} checkpoint={checkpoint} /> : null;
}

/** It reads the changes again after each answer, after a restore, and when it opens. */
function ChangedFilesList({ checkpoint }: { checkpoint: string }) {
  const running = useAuiState((s) => s.thread.isRunning);
  const { restore } = usePanel();
  const [changes, setChanges] = useState<FileChange[]>([]);
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(0);
  const [diff, setDiff] = useState<{ path: string; text: string } | null>(null);
  // Only the answer to the last diff request counts.
  const diffRequest = useRef(0);

  useEffect(() => {
    if (running) return;
    let current = true;
    // A diff that is still on its way is stale now.
    diffRequest.current += 1;
    setDiff(null);
    checkpointChanges(checkpoint).then(
      (list) => current && setChanges(list),
      (error) => console.error("Failed to read the changed files:", error),
    );
    return () => {
      current = false;
    };
  }, [checkpoint, running, opened, restore?.version]);

  if (changes.length === 0) return null;

  const toggle = () => {
    if (!open) setOpened((n) => n + 1);
    setOpen(!open);
  };

  const showDiff = (path: string) => {
    const request = ++diffRequest.current;
    if (diff?.path === path) return setDiff(null);
    checkpointDiff(checkpoint, path).then(
      (text) => request === diffRequest.current && setDiff({ path, text }),
      (error) => console.error("Failed to read the diff:", error),
    );
  };

  return (
    <div className="mb-2 rounded-lg border border-border text-xs">
      <button
        type="button"
        aria-expanded={open}
        onClick={toggle}
        className="flex w-full items-center gap-1 px-2 py-1.5 text-text-muted hover:text-text cursor-pointer"
      >
        <ChevronRightIcon className={cn("w-3 h-3 transition-transform", open && "rotate-90")} />
        {changes.length === 1 ? "1 file changed" : `${changes.length} files changed`} since this
        chat started
      </button>
      {open && (
        <ul className="max-h-60 overflow-y-auto border-t border-border p-1">
          {changes.map((change) => (
            <li key={change.path}>
              <button
                type="button"
                aria-expanded={diff?.path === change.path}
                onClick={() => showDiff(change.path)}
                className="flex w-full items-center gap-2 rounded px-1.5 py-1 text-left text-text hover:bg-bg-muted cursor-pointer"
              >
                <span className="min-w-0 flex-1 truncate">{change.path}</span>
                <span className="text-text-muted">{STATUS_LABEL[change.status]}</span>
                <span className="tabular-nums text-green-600 dark:text-green-400">+{change.added}</span>
                <span className="tabular-nums text-red-600 dark:text-red-400">−{change.removed}</span>
              </button>
              {diff?.path === change.path && <DiffText text={diff.text} />}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DiffText({ text }: { text: string }) {
  // The hunks only: the lines before the first hunk repeat the path.
  const all = text.split("\n");
  const firstHunk = all.findIndex((line) => line.startsWith("@@"));
  const lines = firstHunk < 0 ? all : all.slice(firstHunk);
  return (
    <pre className="mx-1.5 mb-1 max-h-48 overflow-auto rounded bg-bg-muted p-1.5 font-mono text-[11px] leading-snug">
      {lines.map((line, i) => (
        <div
          key={i}
          className={cn(
            line.startsWith("+") && "text-green-700 dark:text-green-400",
            line.startsWith("-") && "text-red-700 dark:text-red-400",
            line.startsWith("@@") && "text-text-muted",
          )}
        >
          {line || " "}
        </div>
      ))}
    </pre>
  );
}
