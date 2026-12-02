import { Extension } from "@tiptap/core";
import type { MarkdownManager } from "@tiptap/markdown";
import type { Token } from "marked";

/**
 * Gives the helper lexer of a markdown manager its own tokenizer, and lets
 * it finish its work. @tiptap/markdown 3.20 runs this helper inside the main
 * lexer, for the nested blocks of task and numbered list items. Two marked
 * rules broke the text around it:
 * - Lexers share the tokenizer of their options, and each lexer that runs
 *   points it at itself. After a task list, the main lexer queued the text
 *   of every later heading and paragraph on the helper.
 * - Only `lex` lexes the queued inline text, and the helper only runs
 *   `blockTokens`. Nested paragraphs, list items and table cells got no text.
 */
export function isolateHelperLexer(manager: MarkdownManager) {
  const { Lexer, defaults } = manager.instance;
  const shared = defaults.tokenizer;
  // A copy keeps the custom rules of a dialect.
  const tokenizer = shared ? Object.assign(Object.create(Object.getPrototypeOf(shared)), shared) : null;
  const helper = new Lexer({ ...defaults, tokenizer });
  const blockTokens = helper.blockTokens.bind(helper);
  // Nested blocks call blockTokens again: finish only the outermost call.
  let depth = 0;
  helper.blockTokens = ((src: string, tokens?: Token[], lastParagraphClipped?: boolean) => {
    if (depth === 0) {
      // No queue and no link definitions of an earlier document.
      helper.inlineQueue = [];
      helper.tokens = Object.assign([], { links: Object.create(null) });
    }
    depth += 1;
    let result: Token[];
    try {
      result = blockTokens(src, tokens, lastParagraphClipped);
    } finally {
      depth -= 1;
    }
    if (depth === 0) {
      // Like `lex`: the inline text, once all link definitions are known.
      for (const next of helper.inlineQueue) helper.inlineTokens(next.src, next.tokens);
      helper.inlineQueue = [];
    }
    return result;
  }) as typeof helper.blockTokens;
  // `lexer` is private in @tiptap/markdown 3.20; its helpers read it on each call.
  (manager as unknown as { lexer: typeof helper }).lexer = helper;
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
