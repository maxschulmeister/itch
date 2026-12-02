import { describe, expect, it } from "vitest";
import { splitDocumentEdit } from "./documentEdit";

describe("splitDocumentEdit", () => {
  it("keeps an answer without a document", () => {
    expect(splitDocumentEdit("It has three parts.")).toEqual({
      text: "It has three parts.",
      document: null,
      writing: false,
    });
  });

  it("takes the new document out of the answer", () => {
    expect(
      splitDocumentEdit("Added the action items.\n<document>\n# Plan\n\n- [ ] Ship\n</document>\nAnything else?"),
    ).toEqual({
      text: "Added the action items.\n\nAnything else?",
      document: "# Plan\n\n- [ ] Ship",
      writing: false,
    });
  });

  it("hides a document that is still streaming", () => {
    expect(splitDocumentEdit("Added them.\n<document>\n# Pl")).toEqual({
      text: "Added them.",
      document: null,
      writing: true,
    });
  });

  it("can make the document empty", () => {
    expect(splitDocumentEdit("Cleared it.\n<document>\n</document>")).toEqual({
      text: "Cleared it.",
      document: "",
      writing: false,
    });
  });

  it("finds the tags only on their own lines", () => {
    const answer = "Use `<document>` tags.";
    expect(splitDocumentEdit(answer)).toEqual({ text: answer, document: null, writing: false });
  });
});
