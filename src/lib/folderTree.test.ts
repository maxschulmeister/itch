import { describe, expect, it } from "vitest";
import { noteFolders } from "./folderTree";

describe("noteFolders", () => {
  it("lists each folder of the notes once, with the folders above them", () => {
    expect(noteFolders(["plan", "work/q4/plan", "work/q4/ideas", "work/old", "home/list"])).toEqual([
      "home",
      "work",
      "work/q4",
    ]);
    expect(noteFolders(["plan"])).toEqual([]);
  });

  it("sorts like the folder tree, not by character code", () => {
    expect(noteFolders(["Work/a", "home/b"])).toEqual(["home", "Work"]);
  });
});
