import { useCallback, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { useNotesActions } from "../../context/NotesContext";
import {
  checkpointChanges,
  createCheckpoint,
  restoreCheckpoint,
  type FileChange,
} from "../../services/checkpoints";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui";

/** How long the Undo of a restore stays. */
const UNDO_MS = 30_000;

const noteId = (path: string) => (path.endsWith(".md") ? path.slice(0, -3) : null);
const changedNotes = (changes: FileChange[]) => changes.flatMap((c) => noteId(c.path) ?? []);

export interface FileRestore {
  /** Changes after each restore, so that lists of changed files reload. */
  version: number;
  restoring: boolean;
  /** Asks the user, then restores the files of checkpoint `id`. */
  request: (id: string) => void;
}

/**
 * Restores the notes folder to a checkpoint. A checkpoint of the current
 * files comes first, so that the toast can undo the restore, also after an
 * error in the middle of a restore.
 */
export function useFileRestore(
  openNoteId: string | null,
  /** True while the chat writes an answer: then no Undo. */
  isRunning: () => boolean,
): {
  restore: FileRestore;
  dialog: React.ReactNode;
} {
  const { savePendingEdits, ignoreFileChanges, refreshNotes, reloadCurrentNote, clearSelection } =
    useNotesActions();
  const [version, setVersion] = useState(0);
  const [restoring, setRestoring] = useState(false);
  const [pending, setPending] = useState<{ id: string; changes: FileChange[] } | null>(null);
  // The toast's Undo runs later: it reads the newest values from refs.
  const openNoteRef = useRef(openNoteId);
  openNoteRef.current = openNoteId;
  const isRunningRef = useRef(isRunning);
  isRunningRef.current = isRunning;
  // One restore at a time: its checkpoint for Undo must not mix with another.
  const busyRef = useRef(false);
  // Only the answer to the last restore request opens the dialog.
  const requestRef = useRef(0);

  // The functions from the notes context are stable, so `restore` is too.
  const restore = useCallback(
    async function restore(id: string): Promise<void> {
      const undoAction = (undo: string | null) =>
        undo
          ? {
              label: "Undo",
              onClick: () => {
                if (isRunningRef.current()) {
                  toast.error("Wait until the answer is done, then undo.");
                } else {
                  void restore(undo);
                }
              },
            }
          : undefined;
      if (busyRef.current) return;
      busyRef.current = true;
      setRestoring(true);
      let changes: FileChange[] = [];
      let before: string | null = null;
      let restored = false;
      try {
        await savePendingEdits();
        changes = await checkpointChanges(id);
        before = await createCheckpoint();
        restored = true;
        ignoreFileChanges(changedNotes(changes));
        await restoreCheckpoint(id);
        toast("Files restored", { duration: UNDO_MS, action: undoAction(before) });
      } catch (error) {
        toast.error(`Could not restore the files: ${error}`, {
          duration: UNDO_MS,
          action: undoAction(before),
        });
      } finally {
        if (restored) {
          // The file watcher reports the writes late on a large folder.
          ignoreFileChanges(changedNotes(changes));
          // A note that the restore removed cannot reload: close it.
          const openId = openNoteRef.current;
          const open = openId ? changes.find((change) => noteId(change.path) === openId) : null;
          if (open?.status === "added") clearSelection();
          else if (open) await reloadCurrentNote();
          await refreshNotes();
          setVersion((v) => v + 1);
        }
        setRestoring(false);
        busyRef.current = false;
      }
    },
    [savePendingEdits, ignoreFileChanges, clearSelection, reloadCurrentNote, refreshNotes],
  );

  const request = useCallback(
    (id: string) => {
      const current = ++requestRef.current;
      savePendingEdits()
        .then(() => checkpointChanges(id))
        .then(
          (changes) => current === requestRef.current && setPending({ id, changes }),
          (error) => toast.error(`Could not read the changes: ${error}`),
        );
    },
    [savePendingEdits],
  );

  const deleted = pending?.changes.filter((change) => change.status === "added").length ?? 0;
  const count = pending?.changes.length ?? 0;
  const dialog = (
    <AlertDialog open={!!pending} onOpenChange={(open) => !open && setPending(null)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Restore the files from before this answer?</AlertDialogTitle>
          <AlertDialogDescription>
            {count === 0
              ? "No file changed since then."
              : `${count === 1 ? "1 file changes" : `${count} files change`}${
                  deleted ? `, and ${deleted} new ${deleted === 1 ? "file is" : "files are"} deleted` : ""
                }. This also undoes your own edits since then.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={count === 0}
            onClick={() => {
              if (pending) void restore(pending.id);
              setPending(null);
            }}
          >
            Restore
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  const restoreState = useMemo(() => ({ version, restoring, request }), [version, restoring, request]);
  return { restore: restoreState, dialog };
}
