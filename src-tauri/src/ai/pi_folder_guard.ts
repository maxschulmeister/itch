// Itch loads this pi extension for chats with tools. pi's tools accept any
// path, so this blocks each tool call whose `path` is outside the working
// folder (the notes folder), also through symlinks. Changes to hidden files
// and folders (.git, .obsidian) are blocked too: checkpoints leave them out,
// and a change to .git/config could make git run a program.
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const OUTSIDE = { block: true, reason: "Only paths in the notes folder are allowed." };
const HIDDEN = { block: true, reason: "Hidden files and folders cannot be changed." };

/** The real path of `path`, or null when a broken symlink is on the way. */
function realPath(path: string): string | null {
  let rest = "";
  for (let p = path; ; ) {
    try {
      return join(realpathSync(p), rest);
    } catch {}
    try {
      lstatSync(p);
      return null; // It exists, but does not resolve: a broken symlink.
    } catch {}
    const parent = dirname(p);
    if (parent === p) return null;
    rest = join(basename(p), rest);
    p = parent;
  }
}

export default function (pi: any) {
  pi.on("tool_call", (event: any, ctx: any) => {
    const raw = event.input?.path;
    if (raw === undefined || raw === null || raw === "") return; // The folder itself.
    let path = typeof raw === "string" ? raw.replace(/^@/, "") : "";
    if (path === "~" || path.startsWith("~/") || path.startsWith("~\\")) {
      path = homedir() + path.slice(1);
    }
    let root: string;
    try {
      root = realpathSync(ctx.cwd);
    } catch {
      return OUTSIDE; // The notes folder is gone.
    }
    const target = path ? realPath(resolve(ctx.cwd, path)) : null;
    if (target === null || (target !== root && !target.startsWith(root + sep))) return OUTSIDE;
    const changes = event.toolName === "edit" || event.toolName === "write";
    if (changes && relative(root, target).split(sep).some((part) => part.startsWith("."))) {
      return HIDDEN;
    }
  });
}
