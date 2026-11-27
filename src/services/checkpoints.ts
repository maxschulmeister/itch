import { invoke } from "@tauri-apps/api/core";

/** One changed file since a checkpoint. */
export interface FileChange {
  /** The path in the notes folder, with `/` separators. */
  path: string;
  status: "added" | "modified" | "deleted";
  added: number;
  removed: number;
}

/** Saves a checkpoint of the notes folder. Null when git is not installed. */
export const createCheckpoint = () => invoke<string | null>("ai_checkpoint_create");

/** Restores the files of checkpoint `id`. Save a checkpoint first, to undo it. */
export const restoreCheckpoint = (id: string) => invoke<void>("ai_checkpoint_restore", { id });

export const checkpointChanges = (id: string) =>
  invoke<FileChange[]>("ai_checkpoint_changes", { id });

export const checkpointDiff = (id: string, path: string) =>
  invoke<string>("ai_checkpoint_diff", { id, path });
