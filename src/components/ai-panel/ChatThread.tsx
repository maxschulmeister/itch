import { memo, useContext, useMemo, useState, type ComponentProps } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  ActionBarPrimitive,
  AuiIf,
  BranchPickerPrimitive,
  ComposerPrimitive,
  ErrorPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAui,
  useAuiState,
} from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import remarkGfm from "remark-gfm";
import type { Editor as TiptapEditor } from "@tiptap/react";
import { cn } from "../../lib/utils";
import { openExternalLink } from "../../lib/url";
import { useOptionalNotesData } from "../../context/NotesContext";
import { AI_PROVIDERS, providerName, thinkingLabel } from "../../services/inlineAi";
import {
  ArrowBackUpIcon,
  ArrowDownIcon,
  ArrowDownToLineIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  FolderIcon,
  NoteIcon,
  PencilIcon,
  RefreshCwIcon,
  ReplaceIcon,
  XIcon,
} from "../icons";
import { AiModelOptions, AiThinkingOptions, modelLabel } from "../ai/AiModelOptions";
import { applyMarkdown, editorShown, replaceDocument } from "../editor/AiAssist";
import { ChangedFiles } from "./ChangedFiles";
import { messageCheckpoint, messageText } from "./chatPrompt";
import { messageDocument, messageEdit } from "./documentEdit";
import { noteFolders } from "../../lib/folderTree";
import { SelectionLabelContext, usePanel, type PanelScope } from "./panelContext";
import { isOutsideNotesFolder } from "./useChatContext";
import { PanelIconButton } from "./PanelIconButton";

/** The open chat: its messages and the composer. */
export function ChatThread({ scope }: { scope: PanelScope }) {
  return (
    <ThreadPrimitive.Root className="flex-1 min-h-0 flex flex-col">
      <ThreadPrimitive.Viewport className="relative flex-1 min-h-0 overflow-y-auto px-3 pt-3 flex flex-col">
        <AuiIf condition={(s) => s.thread.isEmpty}>
          <p className="m-auto max-w-56 text-center text-sm text-text-muted">
            {scope === "folder"
              ? "Ask about the open note, a selection, or other notes and folders with [[."
              : scope === "file"
                ? "Ask about this file or a selection."
                : "Ask about the open document or a selection."}
          </p>
        </AuiIf>
        <div className="flex flex-col gap-4 pb-4">
          <ThreadPrimitive.Messages>{() => <ChatMessage />}</ThreadPrimitive.Messages>
        </div>
        <ThreadPrimitive.ViewportFooter className="sticky bottom-0 mt-auto flex flex-col bg-bg pb-3">
          <ThreadPrimitive.ScrollToBottom asChild>
            <PanelIconButton
              label="Scroll to the end"
              className="absolute -top-9 self-center rounded-full border border-border bg-bg disabled:invisible"
            >
              <ArrowDownIcon className="w-4 h-4" />
            </PanelIconButton>
          </ThreadPrimitive.ScrollToBottom>
          <ChangedFiles />
          <Composer />
        </ThreadPrimitive.ViewportFooter>
      </ThreadPrimitive.Viewport>
    </ThreadPrimitive.Root>
  );
}

function ChatMessage() {
  const role = useAuiState((s) => s.message.role);
  const editing = useAuiState((s) => s.message.composer.isEditing);
  if (editing) return <EditComposer />;
  return role === "user" ? <UserMessage /> : <AssistantMessage />;
}

/**
 * The actions of the last message always show. The actions of earlier
 * messages show on hover and keyboard focus, without a layout shift.
 */
function useActionBarClass(): string {
  const isLast = useAuiState((s) => s.message.isLast);
  return cn(
    "flex",
    !isLast && "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
  );
}

function UserMessage() {
  const actionBarClass = useActionBarClass();
  return (
    <MessagePrimitive.Root className="group flex flex-col items-end gap-1">
      <div className="max-w-[90%] rounded-xl bg-bg-muted px-3 py-2 text-sm text-text whitespace-pre-wrap break-words">
        <MessagePrimitive.Parts />
      </div>
      <div className="flex items-center gap-0.5">
        <BranchPicker />
        <ActionBarPrimitive.Root hideWhenRunning className={actionBarClass}>
          <ActionBarPrimitive.Edit asChild>
            <PanelIconButton label="Edit">
              <PencilIcon className="w-3.5 h-3.5" />
            </PanelIconButton>
          </ActionBarPrimitive.Edit>
        </ActionBarPrimitive.Root>
      </div>
    </MessagePrimitive.Root>
  );
}

/** A link in an answer opens in the browser, never in the app window. */
function ChatLink({ href, node: _node, ...props }: ComponentProps<"a"> & { node?: unknown }) {
  return (
    <a
      {...props}
      href={href}
      onClick={(e) => {
        e.preventDefault();
        openExternalLink(href ?? "");
      }}
    />
  );
}

const MARKDOWN_COMPONENTS = { a: ChatLink };
const REMARK_PLUGINS = [remarkGfm];

const MarkdownText = memo(function MarkdownText() {
  return (
    <MarkdownTextPrimitive
      remarkPlugins={REMARK_PLUGINS}
      components={MARKDOWN_COMPONENTS}
      className="ai-chat-markdown text-sm text-text"
    />
  );
});

function Reasoning({ text, running }: { text: string; running: boolean }) {
  // Open while it streams, unless the user closes it.
  const [open, setOpen] = useState<boolean | null>(null);
  const expanded = open ?? running;
  return (
    <div className="mb-2 text-xs text-text-muted">
      <button
        type="button"
        onClick={() => setOpen(!expanded)}
        aria-expanded={expanded}
        className="flex items-center gap-1 cursor-pointer hover:text-text"
      >
        <ChevronRightIcon className={cn("w-3 h-3 transition-transform", expanded && "rotate-90")} />
        {running ? "Thinking…" : "Thoughts"}
      </button>
      {expanded && (
        <p className="mt-1 pl-4 border-l border-border whitespace-pre-wrap break-words">{text}</p>
      )}
    </div>
  );
}

/** Tool arguments that say what a tool call works on, by priority. */
const DETAIL_KEYS = ["path", "file_path", "filePath", "command", "query", "pattern", "paths", "title"];

/** What a tool call works on: a path, a command or a query. */
function toolDetail(args: Record<string, unknown>, folder: string | null): string {
  const key = DETAIL_KEYS.find((k) => {
    const value = args[k];
    return (typeof value === "string" || Array.isArray(value)) && value.length > 0;
  });
  const value = key === undefined ? undefined : args[key];
  const text = Array.isArray(value) ? value.join(", ") : typeof value === "string" ? value : "";
  if (!folder) return text;
  // Paths in the notes folder show without the folder, also on Windows.
  const base = folder.replace(/[\\/]+$/, "");
  return text.split(`${base}/`).join("").split(`${base}\\`).join("");
}

/** One tool call of the agent: a short line, and its output on click. */
const ToolCall = memo(function ToolCall({
  name,
  args,
  result,
  isError,
  running,
}: {
  name: string;
  args: Record<string, unknown>;
  result: string | undefined;
  isError: boolean;
  running: boolean;
}) {
  const notesFolder = useOptionalNotesData()?.notesFolder ?? null;
  const [open, setOpen] = useState(false);
  const detail = toolDetail(args, notesFolder);
  const state = running ? "running" : result === undefined ? "stopped" : isError ? "failed" : "done";
  return (
    <div className="my-1 text-xs text-text-muted">
      <button
        type="button"
        aria-expanded={open}
        disabled={!result}
        onClick={() => setOpen(!open)}
        className="flex max-w-full items-center gap-1 rounded hover:text-text cursor-pointer disabled:cursor-default"
      >
        <ChevronRightIcon className={cn("w-3 h-3 shrink-0 transition-transform", open && "rotate-90", !result && "invisible")} />
        <span className="shrink-0 font-medium">{name}</span>
        <span className="min-w-0 truncate font-mono">{detail}</span>
        <span className={cn("shrink-0", state === "failed" && "text-red-600 dark:text-red-400")}>
          {state === "running" ? "…" : state === "failed" ? "failed" : state === "stopped" ? "stopped" : ""}
        </span>
      </button>
      {open && result && (
        <pre className="mt-1 ml-4 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded bg-bg-muted p-1.5 font-mono text-[11px]">
          {result}
        </pre>
      )}
    </div>
  );
});

function AssistantMessage() {
  return (
    <MessagePrimitive.Root className="group flex flex-col gap-1">
      <div className="min-w-0 break-words">
        <MessagePrimitive.Parts>
          {({ part }) => {
            if (part.type === "text") return <MarkdownText />;
            if (part.type === "reasoning") {
              return <Reasoning text={part.text} running={part.status.type === "running"} />;
            }
            if (part.type === "tool-call") {
              return (
                <ToolCall
                  name={part.toolName}
                  args={part.args}
                  result={typeof part.result === "string" ? part.result : undefined}
                  isError={!!part.isError}
                  running={part.status.type === "running"}
                />
              );
            }
            return null;
          }}
        </MessagePrimitive.Parts>
        <DocumentEdit />
        <AuiIf
          condition={(s) =>
            s.message.status?.type === "running" &&
            s.message.content.length === 0 &&
            messageEdit(s.message) !== "writing"
          }
        >
          <span role="status" className="text-sm text-text-muted animate-pulse">
            <span aria-hidden="true">●</span>
            <span className="sr-only">The AI is working</span>
          </span>
        </AuiIf>
        <MessagePrimitive.Error>
          <ErrorPrimitive.Root role="alert" className="mt-2 rounded-md border border-red-500/30 bg-red-500/10 p-2 text-sm text-red-600 dark:text-red-300">
            <ErrorPrimitive.Message />
          </ErrorPrimitive.Root>
        </MessagePrimitive.Error>
      </div>
      <div className="flex items-center gap-0.5 -ml-1">
        <BranchPicker />
        <AssistantActions />
      </div>
    </MessagePrimitive.Root>
  );
}

/** What the answer did with the document of a file window. */
function DocumentEdit() {
  const { editor } = usePanel();
  const edit = useAuiState((s) => messageEdit(s.message));
  const document = useAuiState((s) => messageDocument(s.message));
  const running = useAuiState((s) => s.message.status?.type === "running");
  if (!edit || (edit === "writing" && !running)) return null;
  if (edit === "writing") {
    return <p role="status" className="my-1 text-xs text-text-muted animate-pulse">Writing the document…</p>;
  }
  if (edit === "changed") {
    return (
      <p role="status" className="my-1 text-xs text-text-muted">
        You changed the document during the answer, so it kept your version.{" "}
        <button
          type="button"
          onClick={() => document !== null && replaceWithAnswer(editor, document)}
          className="font-medium text-text underline-offset-2 hover:underline cursor-pointer"
        >
          Apply
        </button>
      </p>
    );
  }
  if (edit === "failed") {
    return (
      <p role="alert" className="my-1 text-xs text-red-600 dark:text-red-400">
        Could not put this version into the document. Use Copy to get it.
      </p>
    );
  }
  return (
    <p role="status" className="my-1 text-xs text-text-muted">
      {edit === "unchanged" ? "The document needs no change." : "Updated the document."}
    </p>
  );
}

/** Replaces the document with an answer, then puts the cursor back in it. */
function replaceWithAnswer(editor: TiptapEditor | null, markdown: string) {
  if (!editor || !editorShown(editor)) return;
  replaceDocument(editor, markdown);
  editor.commands.focus();
}

function AssistantActions() {
  const { editor, context, restore } = usePanel();
  const actionBarClass = useActionBarClass();
  // The new document of an answer that edited it.
  const text = useAuiState((s) => messageDocument(s.message) ?? messageText(s.message));
  const checkpoint = useAuiState((s) => messageCheckpoint(s.message));
  const [copied, setCopied] = useState(false);
  const running = useAuiState((s) => s.thread.isRunning);
  const apply = (target: "cursor" | "selection" | "document") => {
    if (!editor || !editorShown(editor) || !text.trim()) return;
    const { from, to } = editor.state.selection;
    if (target === "cursor") applyMarkdown(editor, { from: to, to }, text, "insert");
    else if (target === "selection") applyMarkdown(editor, { from, to }, text, "replace");
    else replaceWithAnswer(editor, text);
  };

  return (
    <ActionBarPrimitive.Root hideWhenRunning className={actionBarClass}>
      <PanelIconButton
        label={copied ? "Copied" : "Copy"}
        disabled={!text}
        onClick={() =>
          invoke("copy_to_clipboard", { text })
            .then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), COPIED_MS);
            })
            .catch((error) => console.error("Failed to copy:", error))
        }
      >
        {copied ? <CheckIcon className="w-3.5 h-3.5" /> : <CopyIcon className="w-3.5 h-3.5" />}
      </PanelIconButton>
      <PanelIconButton label="Insert at the cursor" disabled={!editor || !text} onClick={() => apply("cursor")}>
        <ArrowDownToLineIcon className="w-3.5 h-3.5" />
      </PanelIconButton>
      {/* The AI tools cannot change a document outside the notes folder: the
          answer can replace it. Cmd+Z undoes it. */}
      {context.activeNote && isOutsideNotesFolder(context.activeNote) && !context.hasSelection ? (
        <PanelIconButton label="Replace the whole document" disabled={!editor || !text} onClick={() => apply("document")}>
          <ReplaceIcon className="w-3.5 h-3.5" />
        </PanelIconButton>
      ) : (
        <PanelIconButton
          label="Replace the selection"
          disabled={!context.hasSelection || !text}
          onClick={() => apply("selection")}
        >
          <ReplaceIcon className="w-3.5 h-3.5" />
        </PanelIconButton>
      )}
      {checkpoint && restore && (
        <PanelIconButton
          label="Restore the files from before this answer"
          disabled={running || restore.restoring}
          onClick={() => restore.request(checkpoint)}
        >
          <ArrowBackUpIcon className="w-3.5 h-3.5" />
        </PanelIconButton>
      )}
      <ActionBarPrimitive.Reload asChild>
        <PanelIconButton label="Try again">
          <RefreshCwIcon className="w-3.5 h-3.5" />
        </PanelIconButton>
      </ActionBarPrimitive.Reload>
    </ActionBarPrimitive.Root>
  );
}

const COPIED_MS = 1500;

function BranchPicker() {
  return (
    <BranchPickerPrimitive.Root hideWhenSingleBranch className="flex items-center text-xs text-text-muted">
      <BranchPickerPrimitive.Previous asChild>
        <PanelIconButton label="Previous version">
          <ChevronRightIcon className="w-3.5 h-3.5 rotate-180" />
        </PanelIconButton>
      </BranchPickerPrimitive.Previous>
      <span className="tabular-nums">
        <BranchPickerPrimitive.Number /> / <BranchPickerPrimitive.Count />
      </span>
      <BranchPickerPrimitive.Next asChild>
        <PanelIconButton label="Next version">
          <ChevronRightIcon className="w-3.5 h-3.5" />
        </PanelIconButton>
      </BranchPickerPrimitive.Next>
    </BranchPickerPrimitive.Root>
  );
}

function EditComposer() {
  return (
    <ComposerPrimitive.Root className="ml-auto w-[90%] flex flex-col gap-2 rounded-xl border border-border p-2">
      <ComposerPrimitive.Input
        autoFocus
        className="w-full resize-none bg-transparent text-sm text-text outline-none"
      />
      <div className="flex justify-end gap-1">
        <ComposerPrimitive.Cancel className="h-7 px-2.5 rounded-md text-sm text-text-muted hover:bg-bg-muted cursor-pointer">
          Cancel
        </ComposerPrimitive.Cancel>
        <ComposerPrimitive.Send className="h-7 px-2.5 rounded-md text-sm bg-accent text-text-inverse hover:bg-accent/90 cursor-pointer">
          Send
        </ComposerPrimitive.Send>
      </div>
    </ComposerPrimitive.Root>
  );
}

const MENTION_PATTERN = /\[\[([^\]\n]*)$/;
const MENTION_LIMIT = 8;

type Mention = { folder: string } | { id: string; title: string };

/**
 * The folders, then the notes, that match the `[[` text at the end of the
 * composer. Folders need some text. Notes keep up to half of the list.
 */
function useMentionMatches(text: string): Mention[] | null {
  // A file window has no notes to mention.
  const notes = useOptionalNotesData()?.notes;
  const query = MENTION_PATTERN.exec(text)?.[1];
  return useMemo(() => {
    if (query === undefined || !notes) return null;
    const needle = query.trim().toLowerCase();
    const titles = notes.filter((note) => note.title.toLowerCase().includes(needle));
    const folders = needle
      ? noteFolders(notes.map((note) => note.id))
          .filter((folder) => `${folder}/`.toLowerCase().includes(needle))
          .slice(0, MENTION_LIMIT - Math.min(titles.length, MENTION_LIMIT / 2))
          .map((folder) => ({ folder }))
      : [];
    return [...folders, ...titles.slice(0, MENTION_LIMIT - folders.length)];
  }, [notes, query]);
}

function Composer() {
  const aui = useAui();
  const { scope, context } = usePanel();
  const text = useAuiState((s) => s.composer.text);
  const matches = useMentionMatches(text);
  const [activeIndex, setActiveIndex] = useState(0);
  // Escape closes the list until the text changes.
  const [dismissedText, setDismissedText] = useState<string | null>(null);
  const open = !!matches && matches.length > 0 && dismissedText !== text;
  const index = Math.min(activeIndex, (matches?.length ?? 1) - 1);

  const pick = (mention: Mention) => {
    if ("folder" in mention) context.addFolder(mention.folder);
    else context.addMention({ id: mention.id, title: mention.title });
    aui.composer().setText(text.replace(MENTION_PATTERN, ""));
    setActiveIndex(0);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!open || e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((index + step + matches.length) % matches.length);
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      pick(matches[index]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      setDismissedText(text);
    }
  };

  return (
    <ComposerPrimitive.Root className="relative flex flex-col gap-2 rounded-xl border border-border bg-bg-secondary p-2 focus-within:border-text-muted/40">
      {open && (
        <ul
          id="ai-mention-list"
          role="listbox"
          aria-label="Notes and folders"
          className="absolute bottom-full left-0 right-0 mb-1 max-h-60 overflow-y-auto rounded-lg border border-border bg-bg-elevated p-1 shadow-lg"
        >
          {matches.map((mention, i) => {
            const isFolder = "folder" in mention;
            const Icon = isFolder ? FolderIcon : NoteIcon;
            return (
              <li
                key={isFolder ? `folder:${mention.folder}` : `note:${mention.id}`}
                id={`ai-mention-${i}`}
                role="option"
                aria-selected={i === index}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(mention);
                }}
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm text-text cursor-pointer aria-selected:bg-bg-muted"
              >
                <span aria-hidden="true" className="flex shrink-0">
                  <Icon className="w-3.5 h-3.5 text-text-muted" />
                </span>
                <span className="truncate">{isFolder ? `${mention.folder}/` : mention.title}</span>
                {isFolder && <span className="sr-only"> (folder)</span>}
              </li>
            );
          })}
        </ul>
      )}
      <ContextBadges />
      <ComposerPrimitive.Input
        placeholder="Ask AI…"
        rows={1}
        aria-label="Message"
        // Only the notes folder has notes and folders to mention.
        {...(scope === "folder" && {
          role: "combobox",
          "aria-expanded": open,
          "aria-autocomplete": "list" as const,
          "aria-controls": open ? "ai-mention-list" : undefined,
          "aria-activedescendant": open ? `ai-mention-${index}` : undefined,
        })}
        onKeyDown={onKeyDown}
        cancelOnEscape={!open}
        className="max-h-40 min-h-9 w-full resize-none bg-transparent px-1 text-sm text-text outline-none placeholder:text-text-muted"
      />
      <div className="flex items-center gap-1">
        <ModelPicker />
        <div className="flex-1" />
        <AuiIf condition={(s) => !s.thread.isRunning}>
          <ComposerPrimitive.Send asChild>
            <PanelIconButton label="Send" className="rounded-full bg-accent text-text-inverse hover:bg-accent/90 hover:text-text-inverse">
              <ArrowUpIcon className="w-4 h-4" />
            </PanelIconButton>
          </ComposerPrimitive.Send>
        </AuiIf>
        <AuiIf condition={(s) => s.thread.isRunning}>
          <ComposerPrimitive.Cancel asChild>
            <PanelIconButton label="Stop" className="rounded-full bg-accent text-text-inverse hover:bg-accent/90 hover:text-text-inverse">
              <span className="w-2.5 h-2.5 rounded-[2px] bg-current" />
            </PanelIconButton>
          </ComposerPrimitive.Cancel>
        </AuiIf>
      </div>
    </ComposerPrimitive.Root>
  );
}

function Badge({ label, onRemove, removeLabel }: { label: string; onRemove: () => void; removeLabel: string }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-md bg-bg-muted pl-2 pr-0.5 text-xs text-text">
      <span className="truncate">{label}</span>
      <button
        type="button"
        aria-label={removeLabel}
        title={removeLabel}
        onClick={onRemove}
        className="h-5 w-5 shrink-0 flex items-center justify-center rounded text-text-muted hover:text-text cursor-pointer"
      >
        <XIcon className="w-3 h-3" />
      </button>
    </span>
  );
}

/** What the AI gets with the next message. */
function ContextBadges() {
  const { scope, context } = usePanel();
  const selectionLabel = useContext(SelectionLabelContext);
  const { activeNote, includeActiveNote, mentions, folders } = context;
  if (!activeNote && mentions.length === 0 && folders.length === 0 && !selectionLabel) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {activeNote &&
        (includeActiveNote ? (
          <Badge
            label={activeNote.title}
            removeLabel={`Do not send ${activeNote.title}`}
            onRemove={() => context.setIncludeActiveNote(false)}
          />
        ) : (
          <button
            type="button"
            onClick={() => context.setIncludeActiveNote(true)}
            className="rounded-md border border-dashed border-border px-2 text-xs text-text-muted hover:text-text cursor-pointer"
          >
            {scope === "folder" ? "+ Open note" : scope === "file" ? "+ This file" : "+ Open document"}
          </button>
        ))}
      {selectionLabel && (
        <Badge
          label={selectionLabel}
          removeLabel="Do not send the selection"
          onRemove={context.dismissSelection}
        />
      )}
      {mentions.map((note) => (
        <Badge
          key={note.id}
          label={note.title}
          removeLabel={`Do not send ${note.title}`}
          onRemove={() => context.removeMention(note.id)}
        />
      ))}
      {folders.map((folder) => (
        <Badge
          key={`folder:${folder}`}
          label={`${folder}/`}
          removeLabel={`Remove folder ${folder}/`}
          onRemove={() => context.removeFolder(folder)}
        />
      ))}
    </div>
  );
}

const SELECT_WRAPPER =
  "relative flex items-center gap-1 h-7 px-2 rounded-md text-xs text-text-muted hover:bg-bg-muted has-focus-visible:outline-2 has-focus-visible:outline-accent";
const SELECT = "absolute inset-0 w-full opacity-0 cursor-pointer [&_option]:bg-bg [&_option]:text-text";

/** The AI tool, model and thinking level of the next message. */
function ModelPicker() {
  const { chatModel } = usePanel();
  const { installed, provider, models, model, thinking, thinkingLevels } = chatModel;
  if (!chatModel.ready || !provider) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center">
      {installed.length > 1 && (
        <div className={SELECT_WRAPPER}>
          <span aria-hidden="true" className="text-text">{providerName(provider)}</span>
          <ChevronDownIcon className="w-3 h-3" />
          <select
            aria-label="AI tool"
            value={provider}
            onChange={(e) => chatModel.setProvider(e.target.value as typeof provider)}
            className={SELECT}
          >
            {AI_PROVIDERS.filter((p) => installed.includes(p.id)).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
      )}
      <div className={SELECT_WRAPPER}>
        <span aria-hidden="true" className="max-w-36 truncate text-text">
          {!model && models.status === "loading" ? "Loading…" : modelLabel(models, model)}
        </span>
        <ChevronDownIcon className="w-3 h-3" />
        <select aria-label="Model" value={model} onChange={(e) => chatModel.setModel(e.target.value)} className={SELECT}>
          {model && models.status !== "ready" && <option value={model}>{model}</option>}
          <AiModelOptions state={models} />
        </select>
      </div>
      {thinkingLevels.length > 0 && (
        <div className={SELECT_WRAPPER}>
          <span aria-hidden="true" className="text-text">
            {thinking ? thinkingLabel(thinking) : "Default"}
          </span>
          <ChevronDownIcon className="w-3 h-3" />
          <select
            aria-label="Thinking"
            value={thinking}
            onChange={(e) => chatModel.setThinking(e.target.value)}
            className={SELECT}
          >
            <AiThinkingOptions levels={thinkingLevels} />
          </select>
        </div>
      )}
    </div>
  );
}
