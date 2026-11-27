// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import guard from "./pi_folder_guard";

type Handler = (event: unknown, ctx: { cwd: string }) => unknown;

const temp = mkdtempSync(join(tmpdir(), "itch-guard-"));
const notes = join(temp, "notes");
mkdirSync(join(notes, "Ideas"), { recursive: true });
mkdirSync(join(notes, ".git"));
writeFileSync(join(notes, "Plan.md"), "# Plan");
writeFileSync(join(temp, "outside.md"), "secret");
mkdirSync(join(temp, "notes2"));
symlinkSync(temp, join(notes, "up"));
symlinkSync(join(temp, "new-outside.md"), join(notes, "Escape.md"));
symlinkSync(join(notes, "Plan.md"), join(notes, "Alias.md"));

let handler: Handler = () => undefined;
guard({ on: (_name: string, fn: Handler) => (handler = fn) });

/** True when the guard blocks `tool` with `path` in the notes folder. */
const blocks = (tool: string, path: unknown, cwd = notes) =>
  !!(handler({ toolName: tool, input: path === undefined ? {} : { path } }, { cwd }) as { block?: boolean } | undefined)
    ?.block;

afterAll(() => rmSync(temp, { recursive: true, force: true }));

describe("pi folder guard", () => {
  it("allows paths in the notes folder", () => {
    for (const path of ["Plan.md", "Ideas", "Ideas/New.md", "@Plan.md", join(notes, "Plan.md"), "Alias.md"]) {
      expect(blocks("write", path), path).toBe(false);
    }
    expect(blocks("ls", undefined)).toBe(false);
    expect(blocks("ls", "")).toBe(false);
  });

  it("blocks paths outside the notes folder, also through links", () => {
    for (const path of ["../outside.md", join(temp, "outside.md"), "../notes2/x.md", "up/outside.md", "Escape.md", "~", "~/x.md", "~\\x.md"]) {
      expect(blocks("read", path), path).toBe(true);
    }
    expect(blocks("read", 42)).toBe(true);
    expect(homedir().startsWith(notes)).toBe(false);
  });

  it("blocks changes to hidden files and folders, but not reads", () => {
    for (const path of [".git/config", ".git/hooks/pre-commit", "Ideas/.obsidian/x.json", ".hidden.md"]) {
      expect(blocks("write", path), path).toBe(true);
      expect(blocks("edit", path), path).toBe(true);
    }
    expect(blocks("read", ".git/config")).toBe(false);
  });

  it("blocks everything when the notes folder is gone", () => {
    expect(blocks("read", "Plan.md", join(temp, "missing"))).toBe(true);
  });
});
