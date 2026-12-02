import { MarkdownManager } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import Image from "@tiptap/extension-image";
import CodeBlock from "@tiptap/extension-code-block";
import TaskItem from "@tiptap/extension-task-item";
import { TableKit } from "@tiptap/extension-table";
import { ItchBlockMath } from "../components/editor/MathExtensions";
import { isolateHelperLexer, ItchTaskList } from "../components/editor/taskListMarkdown";
import type { EditorDialect, MarkdownCodec } from "./types";

/**
 * Markdown codec without an editor, for tests. It uses the markdown extensions
 * of the itch editor plus the dialect.
 */
export function createTestCodec(dialect: EditorDialect): MarkdownCodec {
  const manager = new MarkdownManager({
    marked: dialect.marked,
    extensions: [
      StarterKit.configure({ codeBlock: false, ...dialect.starterKit }),
      Image.configure({ inline: dialect.inlineImages }),
      ItchTaskList,
      TaskItem.configure({ nested: true }),
      TableKit,
      CodeBlock,
      ItchBlockMath,
      ...dialect.extensions,
    ],
  });
  isolateHelperLexer(manager);
  return {
    parse: (markdown) => manager.parse(markdown),
    serialize: (json) => manager.serialize(dialect.prepareForSerialize(json)),
    lex: (markdown) => manager.instance.lexer(markdown),
  };
}
