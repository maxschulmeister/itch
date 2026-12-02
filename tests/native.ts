import { readFileSync } from "node:fs";
import { expect, type Page } from "@playwright/test";

export const FILE_PATH = "/tmp/note.md";
export const FILE_TEXT = "Text from the standalone file.";
/** The AI events of a complete answer with `text`. */
export function answer(text: string) {
  return [
    { type: "reasoning", text: "Let me read it." },
    { type: "delta", text },
    { type: "done", text, aborted: false },
  ];
}

export const UNTITLED_PATH = "/app-data/untitled/Untitled.md";

// The official Tauri IPC mock (mockIPC/mockWindows), as a classic script so it
// runs before the app.
const tauriMocks = readFileSync(
  new URL("../node_modules/@tauri-apps/api/mocks.js", import.meta.url),
  "utf8",
).replace(/^export \{.*\};?$/m, "");

type Args = Record<string, any>;

/**
 * The native side of the app, shared by all windows of one test. It keeps the
 * file and the settings in memory, records the commands, and broadcasts
 * `settings-changed` with the full settings after `update_settings`, like the
 * backend.
 */
export class Native {
  file = {
    path: FILE_PATH,
    content: `# Note\n\n${FILE_TEXT}\n`,
    title: "Note",
    modified: 1,
  };
  settings: Args = { theme: { mode: "light" } };
  notesFolder: string | null = null;
  notes: Record<string, string> = {};
  /** The path that the user selects in the native save dialog. */
  pathToSave: string | null = null;
  /** The options of the native save dialogs. */
  saveDialogs: Args[] = [];
  /** The button that the user selects in the native message dialog. */
  messageReply = "Cancel";
  /** The options of the native message dialogs. */
  messages: Args[] = [];
  /** The args of the `save_untitled_file` calls. */
  savedUntitled: Args[] = [];
  /** The paths of the `discard_untitled_file` calls. */
  discarded: string[] = [];
  /** The folder that the user selects in the native folder dialog. */
  folderToChoose: string | null = null;
  /** When set, the native Settings window does not open, with this error. */
  settingsWindowError: string | null = null;
  calls: string[] = [];
  unexpected: string[] = [];
  /**
   * The `show_settings_window` calls. `pixel` is a PNG of the viewport center
   * when the backend shows the window: the first frame that the user sees.
   */
  shows: { background: number[]; pixel: Buffer }[] = [];
  /** An Outline connection with one document, when set. */
  outline: { title: string; text: string } | null = null;
  /**
   * The chats of the AI panel, by id, like the backend chat storage. `file`:
   * the file of a file window chat, else null (the notes folder).
   */
  chats = new Map<string, { chat: Args; messages: Args[]; file: string | null }>();
  /** The `ai_prompt` calls. */
  aiPrompts: Args[] = [];
  /** The session ids of the `ai_close` calls. */
  aiCloses: string[] = [];
  /**
   * The events of the next answers: each `ai_prompt` sends the first list.
   * A list without a `done` event keeps the run open until `ai_abort`.
   */
  aiReplies: Args[][] = [];
  /** The open `ai_prompt` channel of each session, and its next message index. */
  private aiChannels = new Map<string, { id: number; next: number }>();
  private chatIds = 0;
  /** The ids of the next `ai_checkpoint_create` calls. Empty: no git. */
  checkpoints: string[] = [];
  /** When set, `ai_checkpoint_create` fails with this error. */
  checkpointError: string | null = null;
  /** The ids of the `ai_checkpoint_restore` calls. */
  restores: string[] = [];
  /** The reply of `ai_checkpoint_changes`. */
  changedFiles: Args[] = [];
  /** The reply of `ai_checkpoint_diff`. */
  diffText = "";
  /** The version that the update feed offers. Null: Itch is up to date. */
  updateVersion: string | null = null;
  /** When set, the update check fails with this error. */
  updateCheckError: string | null = null;
  /** When set, the update download fails with this error. */
  updateInstallError: string | null = null;
  private settingsLoaded: Promise<void> = Promise.resolve();

  /** Holds `get_settings` replies until the returned function is called. */
  holdSettings() {
    let release!: () => void;
    this.settingsLoaded = new Promise((resolve) => (release = resolve));
    return release;
  }
  private windows: Page[] = [];
  private labels = new Map<Page, string>();

  count(cmd: string) {
    return this.calls.filter((c) => c === cmd).length;
  }

  /** Opens `url` in `page` as the native window `label`. */
  async open(page: Page, url: string, label: string) {
    this.windows.push(page);
    this.labels.set(page, label);
    await page.exposeFunction("__native", (cmd: string, args: Args) =>
      this.invoke(cmd, args, page),
    );
    await page.addInitScript(`${tauriMocks}
      mockWindows(${JSON.stringify(label)});
      mockConvertFileSrc("macos");
      mockIPC((cmd, args) => window.__native(cmd, args), { shouldMockEvents: true });
      // The mock drops emitTo; send it to the native side like Tauri does.
      const invokeInWindow = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = (cmd, args, options) =>
        cmd === "plugin:event|emit_to"
          ? window.__native(cmd, args)
          : invokeInWindow(cmd, args, options);`);
    await page.goto(url);
  }

  /** Opens a new untitled file window, with an empty file. */
  async openUntitledWindow(page: Page) {
    this.file = { path: UNTITLED_PATH, content: "", title: "Untitled", modified: 1 };
    await this.open(
      page,
      `/?mode=preview&file=${encodeURIComponent(UNTITLED_PATH)}&untitled=1`,
      "preview-untitled-1",
    );
    await expect(page.locator(".ProseMirror")).toBeVisible();
  }

  /** The library with the notes "plan" and "ideas", and "plan" open. */
  async openLibrary(page: Page) {
    this.notesFolder = "/tmp/notes";
    this.notes = { plan: "# Plan\n\nShip the panel.", ideas: "# Ideas\n\nMore tests." };
    await this.open(page, "/", "main");
    await page.getByText("Ship the panel.").click();
    await expect(page.locator(".ProseMirror")).toContainText("Ship the panel.");
  }

  async openFileWindow(page: Page) {
    await this.open(page, `/?mode=preview&file=${encodeURIComponent(FILE_PATH)}`, "preview");
    await expect(page.locator(".ProseMirror")).toContainText(FILE_TEXT);
  }

  /** Waits until no window writes the settings for 500 ms. */
  async settled() {
    let before: number;
    do {
      before = this.count("update_settings");
      await new Promise((resolve) => setTimeout(resolve, 500));
    } while (this.count("update_settings") !== before);
  }

  private async show(page: Page, args: Args) {
    const { width, height } = page.viewportSize()!;
    const pixel = await page.screenshot({
      clip: { x: Math.floor(width / 2), y: Math.floor(height / 2), width: 1, height: 1 },
    });
    this.shows.push({ background: args.background, pixel });
    return null;
  }

  /** Sends more events to the open answer of the last `ai_prompt`. */
  continueAnswer(page: Page, events: Args[]) {
    const channel = this.aiChannels.get(this.aiPrompts[this.aiPrompts.length - 1].sessionId);
    if (!channel) throw new Error("No open answer");
    this.sendChannel(page, channel, events);
  }

  /** Sends `messages` to a Tauri `Channel` argument of `page`, in order. */
  private sendChannel(page: Page, channel: { id: number; next: number }, messages: unknown[]) {
    const first = channel.next;
    channel.next += messages.length;
    page
      .evaluate(
        ([id, first, messages]) =>
          messages.forEach((message, i) =>
            (window as any).__TAURI_INTERNALS__.runCallback(id, { index: first + i, message }),
          ),
        [channel.id, first, messages] as const,
      )
      .catch((error) => {
        if (!page.isClosed()) this.unexpected.push(`channel: ${error}`);
      });
  }

  private broadcast(event: string, payload: unknown, label?: string) {
    for (const page of this.windows) {
      if (label && this.labels.get(page) !== label) continue;
      page
        .evaluate(
          ([event, payload]) =>
            (window as any).__TAURI_INTERNALS__.invoke("plugin:event|emit", { event, payload }),
          [event, payload] as const,
        )
        .catch(() => {});
    }
  }

  private invoke(cmd: string, args: Args, page: Page) {
    this.calls.push(cmd);
    switch (cmd) {
      case "read_file_direct":
        return structuredClone(this.file);
      case "save_file_direct":
        this.file = {
          ...this.file,
          content: args.content,
          // Like the backend: the first line without the heading mark.
          title: args.content.trim().split("\n")[0].replace(/^# /, "") || "Untitled",
          modified: this.file.modified + 1,
        };
        return structuredClone(this.file);
      case "get_settings":
        return this.settingsLoaded.then(() => structuredClone(this.settings));
      case "update_settings":
        this.settings = structuredClone(args.newSettings);
        // Sent after the command returns, like the backend event.
        setTimeout(this.broadcast.bind(this), 0, "settings-changed", this.settings);
        return null;
      case "get_notes_folder":
        return this.notesFolder;
      case "set_notes_folder":
      case "close_notes_folder":
        this.notesFolder = args.path ?? null;
        setTimeout(() => {
          this.broadcast("settings-changed", this.settings);
          this.broadcast("set-notes-folder", this.notesFolder);
        });
        return this.notesFolder;
      case "get_recent_files":
        // No recent files: the start screen shows its empty state.
        return [];
      case "connections_list":
        // Without `outline`: no connections, the library is the notes folder only.
        return this.outline ? [{ id: "conn1", kind: "outline", name: "Team", baseUrl: "https://outline.test" }] : [];
      case "connection_request": {
        // A small Outline server: one collection with one document.
        const doc = this.outline;
        const document = {
          id: "doc1",
          title: doc?.title,
          text: doc?.text,
          revision: 1,
          updatedAt: "2026-01-01T00:00:00Z",
          collectionId: "col1",
          parentDocumentId: null,
          url: "/doc/doc1",
        };
        const data: Record<string, unknown> = {
          "/api/collections.list": [{ id: "col1", name: "Handbook", index: "a" }],
          "/api/collections.documents": [{ id: "doc1", title: doc?.title, children: [] }],
          "/api/documents.info": document,
          // The autosave of an edit.
          "/api/documents.update": { ...document, revision: 2 },
        };
        if (!doc || !(args.path in data)) {
          this.unexpected.push(`connection_request ${args.path}`);
          return { status: 404, body: { message: "Not in the test server" }, retryAfter: null };
        }
        return { status: 200, body: { data: data[args.path] }, retryAfter: null };
      }
      case "get_default_ignored_patterns":
        return ["node_modules", ".git"];
      case "plugin:dialog|save":
        this.saveDialogs.push(args.options);
        return this.pathToSave;
      case "plugin:dialog|message":
        this.messages.push(args);
        return this.messageReply;
      case "create_untitled_file":
      case "cancel_quit":
        return null;
      case "save_untitled_file":
        this.savedUntitled.push(args);
        this.file = { ...this.file, path: args.path, modified: this.file.modified + 1 };
        return structuredClone(this.file);
      case "discard_untitled_file":
        this.discarded.push(args.path);
        return null;
      case "plugin:window|close":
        // Tauri asks the window before it closes it.
        setTimeout(this.broadcast.bind(this), 0, "tauri://close-requested", null, this.labels.get(page));
        return null;
      case "open_folder_dialog":
        return this.folderToChoose;
      case "list_notes":
        return Object.entries(this.notes).map(([id, content]) => ({
          id,
          title: id,
          preview: content,
          modified: 1,
        }));
      case "read_note":
        return { id: args.id, title: args.id, content: this.notes[args.id], path: `${this.notesFolder}/${args.id}.md`, modified: 1 };
      case "save_note":
        this.notes[args.id] = args.content;
        return { id: args.id, title: args.id, content: args.content, path: `${this.notesFolder}/${args.id}.md`, modified: 2 };
      case "start_file_watcher":
        return null;
      case "plugin:event|emit_to":
        // Tauri sends the event only to the windows with the target label.
        setTimeout(this.broadcast.bind(this), 0, args.event, args.payload, args.target.label);
        return null;
      case "git_is_available":
        return true;
      case "git_get_status":
        // The library is not a git repository.
        return {
          isRepo: false,
          hasRemote: false,
          hasUpstream: false,
          remoteUrl: null,
          changedCount: 0,
          aheadCount: 0,
          behindCount: 0,
          currentBranch: null,
          error: null,
        };
      case "preview_note_name":
        // The default "Untitled" template has no date tokens to expand.
        return args.template;
      case "get_cli_status":
        return { supported: false, installed: false, path: null };
      case "ai_providers":
        return ["pi", "claude", "codex", "opencode", "ollama"];
      case "ai_list_models":
        return {
          models: [{ id: "model-a", name: "Model A", group: "Test", thinkingLevels: [] }],
          defaultModel: "model-a",
          defaultThinking: null,
        };
      case "ai_prompt": {
        this.aiPrompts.push(args);
        const channel = { id: args.onEvent.id, next: 0 };
        this.aiChannels.set(args.sessionId, channel);
        // Like the backend: the events come after the command returns.
        setTimeout(() => this.sendChannel(page, channel, this.aiReplies.shift() ?? []));
        return null;
      }
      case "ai_abort": {
        // Like the backend: a stopped run ends with an aborted `done`.
        const channel = this.aiChannels.get(args.sessionId);
        if (channel) this.sendChannel(page, channel, [{ type: "done", text: "", aborted: true }]);
        return null;
      }
      case "ai_close":
        this.aiCloses.push(args.sessionId);
        this.aiChannels.delete(args.sessionId);
        return null;
      case "ai_checkpoint_create":
        if (this.checkpointError) throw new Error(this.checkpointError);
        return this.checkpoints.shift() ?? null;
      case "ai_checkpoint_restore":
        this.restores.push(args.id);
        return null;
      case "ai_checkpoint_changes":
        return structuredClone(this.changedFiles);
      case "ai_checkpoint_diff":
        return this.diffText;
      case "ai_chat_list":
        return [...this.chats.values()]
          .filter(({ file }) => file === (args.file ?? null))
          .map(({ chat }) => chat)
          .sort((a, b) => b.updatedAt - a.updatedAt);
      case "ai_chat_create": {
        const id = `chat${++this.chatIds}`;
        const chat = { id, archived: false, custom: args.custom ?? undefined, createdAt: 1, updatedAt: 1 };
        this.chats.set(id, { chat, messages: [], file: args.file ?? null });
        return structuredClone(chat);
      }
      case "ai_chat_get":
        return structuredClone(this.chats.get(args.id)!.chat);
      case "ai_chat_rename":
        this.chats.get(args.id)!.chat.title = args.title;
        return null;
      case "ai_chat_set_archived":
        this.chats.get(args.id)!.chat.archived = args.archived;
        return null;
      case "ai_chat_set_custom":
        this.chats.get(args.id)!.chat.custom = args.custom ?? undefined;
        return null;
      case "ai_chat_delete":
        this.chats.delete(args.id);
        return null;
      case "ai_chat_messages":
        return structuredClone(this.chats.get(args.id)!.messages);
      case "ai_chat_append": {
        const stored = this.chats.get(args.id)!;
        const index = stored.messages.findIndex((item) => item.message.id === args.item.message.id);
        if (index >= 0) stored.messages[index] = args.item;
        else stored.messages.push(args.item);
        stored.chat.updatedAt += 1;
        return null;
      }
      case "open_settings_window":
        if (this.settingsWindowError) throw new Error(this.settingsWindowError);
        return null;
      case "show_settings_window":
        return this.show(page, args);
      case "set_title_bar_theme":
        return null;
      case "plugin:app|version":
        return "1.2.0";
      case "plugin:updater|check":
        if (this.updateCheckError) throw new Error(this.updateCheckError);
        return this.updateVersion
          ? { rid: 1, currentVersion: "1.2.0", version: this.updateVersion, rawJson: {} }
          : null;
      case "plugin:updater|download_and_install":
        if (this.updateInstallError) throw new Error(this.updateInstallError);
        this.sendChannel(page, { id: args.onEvent.id, next: 0 }, [
          { event: "Started", data: { contentLength: 100 } },
          { event: "Progress", data: { chunkLength: 100 } },
          { event: "Finished" },
        ]);
        return null;
      case "restart_app":
        return null;
    }
    // The labels of the open windows, for Window.getByLabel and getAllWindows.
    if (cmd === "plugin:window|get_all_windows") {
      return this.windows.filter((page) => !page.isClosed()).map((page) => this.labels.get(page));
    }
    // Other native window calls (theme, close) have no app data.
    if (cmd.startsWith("plugin:window|")) return null;
    this.unexpected.push(cmd);
    throw new Error(`Unexpected IPC command: ${cmd}`);
  }
}
