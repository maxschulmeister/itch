import TaskList from "@tiptap/extension-task-list";
import type { MarkdownTokenizer } from "@tiptap/core";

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
