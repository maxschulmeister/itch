import { describe, expect, it } from "vitest";
import { getSchema, type JSONContent } from "@tiptap/core";
import { MarkdownManager } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import TaskItem from "@tiptap/extension-task-item";
import { TableKit } from "@tiptap/extension-table";
import TaskList from "@tiptap/extension-task-list";
import { isolateHelperLexer } from "./markdownHelperLexer";

const extensions = [StarterKit, TaskList, TaskItem.configure({ nested: true }), TableKit];
const manager = new MarkdownManager({ extensions });
isolateHelperLexer(manager);
const schema = getSchema(extensions);

/** Parses like the editor, and fails like the editor on invalid content. */
function parse(markdown: string): JSONContent {
  const json = manager.parse(markdown);
  schema.nodeFromJSON(json).check();
  return json;
}

const taskChildren = (json: JSONContent) => json.content?.[0].content?.[0].content ?? [];

describe("markdown with nested blocks", () => {
  it("parses a plain list inside a task item, with its formatting", () => {
    const json = parse('- [ ] Plan:\n  - Show "+N more in [category]"\n  - Hide **it**');
    expect(taskChildren(json)[1]).toEqual({
      type: "bulletList",
      content: [
        {
          type: "listItem",
          content: [{ type: "paragraph", content: [{ type: "text", text: 'Show "+N more in [category]"' }] }],
        },
        {
          type: "listItem",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: "Hide " },
                { type: "text", text: "it", marks: [{ type: "bold" }] },
              ],
            },
          ],
        },
      ],
    });
  });

  it("keeps a paragraph inside a task item", () => {
    const json = parse("- [ ] Plan\n\n  Details *here*");
    expect(taskChildren(json)[1]).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "Details " },
        { type: "text", text: "here", marks: [{ type: "italic" }] },
      ],
    });
  });

  it("keeps headings and paragraphs after a task list", () => {
    const json = parse("- [ ] One\n\n## Next **step**\n\nSome *text*\n\n- [ ] Two\n\n## Last");
    const blocks = json.content?.map((node) =>
      node.type === "taskList" ? "taskList" : `${node.type}: ${node.content?.map((child) => child.text).join("")}`,
    );
    expect(blocks).toEqual(["taskList", "heading: Next step", "paragraph: Some text", "taskList", "heading: Last"]);
  });

  it("keeps the text of a table inside a task item", () => {
    const json = parse("- [ ] Plan\n\n  | Head |\n  | --- |\n  | **Cell** |");
    const text = JSON.stringify(taskChildren(json)[1]);
    expect(text).toContain('"text":"Head"');
    expect(text).toContain('"text":"Cell","marks":[{"type":"bold"}]');
  });

  it("keeps the second paragraph of a numbered list item", () => {
    const json = parse("1. First\n\n   More *text*\n2. Second");
    expect(json.content?.[0].content?.[0].content?.[1]).toEqual({
      type: "paragraph",
      content: [
        { type: "text", text: "More " },
        { type: "text", text: "text", marks: [{ type: "italic" }] },
      ],
    });
  });

  it("does not take a reference link from an earlier document", () => {
    parse("- [ ] One\n\n  [ref]: https://first.example");
    const json = parse("- [ ] Two\n\n  See [B][ref]");
    expect(JSON.stringify(json)).not.toContain("first.example");
  });

  it("writes the nested list back as it was", () => {
    const markdown = "- [ ] Plan:\n  - Show more\n  - Hide **it**";
    expect(manager.serialize(parse(markdown)).trim()).toBe(markdown);
  });
});
