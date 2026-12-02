import TaskList from "@tiptap/extension-task-list";
import { Extension, type MarkdownTokenizer } from "@tiptap/core";
import type { MarkdownManager } from "@tiptap/markdown";

type Lexer = Parameters<MarkdownTokenizer["tokenize"]>[2];
type Token = ReturnType<Lexer["blockTokens"]>[number];

const base = TaskList.config.markdownTokenizer as MarkdownTokenizer;

/**
 * Lexes the inline text of block tokens. The `blockTokens` helper of
 * @tiptap/markdown 3.20 leaves it for a pass that never runs, so a plain list
 * or a paragraph inside a task item lost its text formatting, and the editor
 * rejected its list items.
 */
function lexInline(tokens: Token[], lexer: Lexer): Token[] {
  for (const token of tokens) {
    const textBlock = token.type === "text" || token.type === "paragraph" || token.type === "heading";
    if (textBlock && typeof token.text === "string" && !token.tokens?.length) {
      token.tokens = lexer.inlineTokens(token.text);
    } else if (token.type === "list") {
      lexInline(token.items ?? [], lexer);
    } else if (token.type === "list_item" || token.type === "blockquote") {
      lexInline(token.tokens ?? [], lexer);
    }
  }
  return tokens;
}

/**
 * Gives the helper lexer of a markdown manager its own copy of the
 * tokenizer. marked lexers share the tokenizer of their options, and each
 * lexer that runs points it at itself. The task list tokenizer runs the
 * helper inside the main lexer, so the main lexer queued the text of each
 * heading and paragraph after a task list on the helper, where it was lost.
 */
export function isolateHelperLexer(manager: MarkdownManager) {
  const { Lexer, defaults } = manager.instance;
  const shared = defaults.tokenizer;
  // A copy keeps the custom rules of a dialect.
  const tokenizer = shared ? Object.assign(Object.create(Object.getPrototypeOf(shared)), shared) : null;
  // `lexer` is private in @tiptap/markdown 3.20; the helpers read it on each call.
  (manager as unknown as { lexer: InstanceType<typeof Lexer> }).lexer = new Lexer({ ...defaults, tokenizer });
}

/** Isolates the helper lexer of the editor's markdown manager. */
export const MarkdownHelperLexer = Extension.create({
  name: "markdownHelperLexer",
  // After the Markdown extension, which makes the manager in onBeforeCreate.
  priority: 50,
  onBeforeCreate() {
    if (this.editor.markdown) isolateHelperLexer(this.editor.markdown);
  },
});

/** The task list, with the inline text of its nested blocks. */
export const ItchTaskList = TaskList.extend({
  markdownTokenizer: {
    ...base,
    tokenize: (src, tokens, lexer) =>
      base.tokenize(src, tokens, {
        ...lexer,
        blockTokens: (blockSrc) => lexInline(lexer.blockTokens(blockSrc), lexer),
      }),
  },
});
