use anyhow::Result;
use base64::Engine;
use notify::{Config, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};
use tantivy::collector::TopDocs;
use tantivy::query::QueryParser;
use tantivy::schema::*;
use tantivy::{doc, Index, IndexReader, IndexWriter, ReloadPolicy};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl};
use tauri::webview::WebviewWindowBuilder;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tokio::fs;
use tokio::io::AsyncWriteExt;

mod connections;
mod git;
mod ai;
mod storage;

// Note metadata for list display
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NoteMetadata {
    pub id: String,
    pub title: String,
    pub preview: String,
    pub modified: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CliStatus {
    pub supported: bool,
    pub installed: bool,
    pub path: Option<String>,
}

// Full note content
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Note {
    pub id: String,
    pub title: String,
    pub content: String,
    pub path: String,
    pub modified: i64,
}

// Theme color customization
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ThemeColors {
    pub bg: Option<String>,
    pub bg_secondary: Option<String>,
    pub bg_muted: Option<String>,
    pub bg_emphasis: Option<String>,
    pub text: Option<String>,
    pub text_muted: Option<String>,
    pub text_inverse: Option<String>,
    pub border: Option<String>,
    pub accent: Option<String>,
}

// Theme settings
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeSettings {
    pub mode: String, // "light" | "dark" | "system"
    pub custom_light_colors: Option<ThemeColors>,
    pub custom_dark_colors: Option<ThemeColors>,
}

impl Default for ThemeSettings {
    fn default() -> Self {
        Self {
            mode: "system".to_string(),
            custom_light_colors: None,
            custom_dark_colors: None,
        }
    }
}

// Editor font settings (simplified)
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct EditorFontSettings {
    pub base_font_family: Option<String>, // "system-sans" | "serif" | "monospace"
    pub base_font_size: Option<f32>,      // in px, default 16
    pub bold_weight: Option<i32>,         // 600, 700, 800 for headings and bold
    pub line_height: Option<f32>,         // default 1.6
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TextDirection {
    Auto,
    Ltr,
    Rtl,
}

// App config (stored in app data directory: notes folder path and recent files)
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AppConfig {
    pub notes_folder: Option<String>,
    /// Canonical paths of files opened in file windows, most recent first.
    #[serde(default)]
    pub recent_files: Vec<String>,
}

/// Files that macOS delivers through `RunEvent::Opened` before `setup` runs.
/// AppKit calls `application:openURLs:` before `applicationDidFinishLaunching:` on a cold
/// start, and tao/tauri run `setup` on the latter. `setup` takes the queue (leaving `None`),
/// so later `Opened` events open their files directly.
struct PendingOpenedFiles(Mutex<Option<Vec<PathBuf>>>);

// App settings. Persisted by the `storage` module: app-wide fields in the app data
// directory, folder-specific fields in a per-folder file (also in the app data directory).
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Settings {
    pub theme: ThemeSettings,
    #[serde(rename = "editorFont")]
    pub editor_font: Option<EditorFontSettings>,
    #[serde(rename = "gitEnabled")]
    pub git_enabled: Option<bool>,
    #[serde(rename = "pinnedNoteIds")]
    pub pinned_note_ids: Option<Vec<String>>,
    #[serde(rename = "textDirection")]
    pub text_direction: Option<TextDirection>,
    #[serde(rename = "editorWidth")]
    pub editor_width: Option<String>,
    #[serde(rename = "defaultNoteName")]
    pub default_note_name: Option<String>,
    #[serde(rename = "interfaceZoom")]
    pub interface_zoom: Option<f32>,
    #[serde(rename = "customEditorWidthPx")]
    pub custom_editor_width_px: Option<u32>,
    /// Custom sidebar width in px; `None` means the default width is used.
    #[serde(rename = "sidebarWidthPx")]
    pub sidebar_width_px: Option<u32>,
    /// AI tool for the inline AI menu (`ai::Provider`); `None` uses the first installed tool.
    #[serde(rename = "aiProvider")]
    pub ai_provider: Option<String>,
    /// Default model of each AI tool, by provider; a missing entry uses the tool default.
    #[serde(rename = "aiModels")]
    pub ai_models: Option<std::collections::HashMap<String, String>>,
    /// Default thinking level of each AI tool, by provider; a missing entry uses the tool default.
    #[serde(rename = "aiThinking")]
    pub ai_thinking: Option<std::collections::HashMap<String, String>>,
    /// Older pi model setting. Read once and moved to `ai_models`.
    #[serde(rename = "piModel", skip_serializing)]
    pub pi_model: Option<String>,
    /// Older pi thinking setting. Read once and moved to `ai_thinking`.
    #[serde(rename = "piThinking", skip_serializing)]
    pub pi_thinking: Option<String>,
    /// Older Ollama model setting of the Edit with AI command. Read once and moved to `ai_models`.
    #[serde(rename = "ollamaModel", skip_serializing)]
    pub ollama_model: Option<String>,
    /// Path to the pi executable; `None` searches the PATH.
    #[serde(rename = "piPath")]
    pub pi_path: Option<String>,
    #[serde(rename = "foldersEnabled")]
    pub folders_enabled: Option<bool>,
    #[serde(rename = "ignoredPatterns")]
    pub ignored_patterns: Option<Vec<String>>,
    #[serde(rename = "customColorsLight")]
    pub custom_colors_light: Option<std::collections::HashMap<String, String>>,
    #[serde(rename = "customColorsDark")]
    pub custom_colors_dark: Option<std::collections::HashMap<String, String>>,
}

// Search result
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SearchResult {
    pub id: String,
    pub title: String,
    pub preview: String,
    pub modified: i64,
    pub score: f32,
}

// File watcher state
pub struct FileWatcherState {
    #[allow(dead_code)]
    watcher: RecommendedWatcher,
}

// Tantivy search index state
pub struct SearchIndex {
    index: Index,
    reader: IndexReader,
    writer: Mutex<IndexWriter>,
    #[allow(dead_code)]
    schema: Schema,
    id_field: Field,
    title_field: Field,
    content_field: Field,
    modified_field: Field,
}

impl SearchIndex {
    fn new(index_path: &PathBuf) -> Result<Self> {
        // Build schema
        let mut schema_builder = Schema::builder();
        let id_field = schema_builder.add_text_field("id", STRING | STORED);
        let title_field = schema_builder.add_text_field("title", TEXT | STORED);
        let content_field = schema_builder.add_text_field("content", TEXT | STORED);
        let modified_field = schema_builder.add_i64_field("modified", INDEXED | STORED);
        let schema = schema_builder.build();

        // Create or open index
        std::fs::create_dir_all(index_path)?;
        let index = Index::create_in_dir(index_path, schema.clone())
            .or_else(|_| Index::open_in_dir(index_path))?;

        let reader = index
            .reader_builder()
            .reload_policy(ReloadPolicy::OnCommitWithDelay)
            .try_into()?;

        let writer = index.writer(50_000_000)?; // 50MB buffer

        Ok(Self {
            index,
            reader,
            writer: Mutex::new(writer),
            schema,
            id_field,
            title_field,
            content_field,
            modified_field,
        })
    }

    fn index_note(&self, id: &str, title: &str, content: &str, modified: i64) -> Result<()> {
        let mut writer = self.writer.lock().expect("search writer mutex");

        // Delete existing document with this ID
        let id_term = tantivy::Term::from_field_text(self.id_field, id);
        writer.delete_term(id_term);

        // Add new document
        writer.add_document(doc!(
            self.id_field => id,
            self.title_field => title,
            self.content_field => content,
            self.modified_field => modified,
        ))?;

        writer.commit()?;
        Ok(())
    }

    fn delete_note(&self, id: &str) -> Result<()> {
        let mut writer = self.writer.lock().expect("search writer mutex");
        let id_term = tantivy::Term::from_field_text(self.id_field, id);
        writer.delete_term(id_term);
        writer.commit()?;
        Ok(())
    }

    fn search(&self, query_str: &str, limit: usize) -> Result<Vec<SearchResult>> {
        let searcher = self.reader.searcher();
        let query_parser =
            QueryParser::for_index(&self.index, vec![self.title_field, self.content_field]);

        // Parse query, fall back to prefix query if parsing fails
        let query = query_parser
            .parse_query(query_str)
            .or_else(|_| query_parser.parse_query(&format!("{}*", query_str)))?;

        let top_docs = searcher.search(&query, &TopDocs::with_limit(limit))?;

        let mut results = Vec::with_capacity(top_docs.len());
        for (score, doc_address) in top_docs {
            let doc: TantivyDocument = searcher.doc(doc_address)?;

            let id = doc
                .get_first(self.id_field)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let title = doc
                .get_first(self.title_field)
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();

            let content = doc
                .get_first(self.content_field)
                .and_then(|v| v.as_str())
                .unwrap_or("");

            let modified = doc
                .get_first(self.modified_field)
                .and_then(|v| v.as_i64())
                .unwrap_or(0);

            let preview = generate_preview(content);

            results.push(SearchResult {
                id,
                title,
                preview,
                modified,
                score,
            });
        }

        Ok(results)
    }

    fn rebuild_index(&self, notes_folder: &PathBuf, ignored_dirs: &[String]) -> Result<()> {
        let mut writer = self.writer.lock().expect("search writer mutex");
        writer.delete_all_documents()?;

        if notes_folder.exists() {
            use walkdir::WalkDir;
            for entry in WalkDir::new(notes_folder)
                .max_depth(10)
                .into_iter()
                .filter_entry(|e| is_visible_notes_entry(e, ignored_dirs))
                .flatten()
            {
                let file_path = entry.path();
                if !file_path.is_file() {
                    continue;
                }
                if let Some(id) = id_from_abs_path(notes_folder, file_path, ignored_dirs) {
                    if let Ok(content) = std::fs::read_to_string(file_path) {
                        let modified = entry
                            .metadata()
                            .ok()
                            .and_then(|m| m.modified().ok())
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_secs() as i64)
                            .unwrap_or(0);

                        let title = extract_title(&content);

                        writer.add_document(doc!(
                            self.id_field => id.as_str(),
                            self.title_field => title,
                            self.content_field => content.as_str(),
                            self.modified_field => modified,
                        ))?;
                    }
                }
            }
        }

        writer.commit()?;
        Ok(())
    }
}

// App state with improved structure
pub struct AppState {
    pub app_config: RwLock<AppConfig>,  // notes_folder path (stored in app data)
    pub settings: RwLock<Settings>,      // global + current folder settings (see storage.rs)
    pub app_data_dir: PathBuf,
    pub notes_cache: RwLock<HashMap<String, NoteMetadata>>,
    pub file_watcher: Mutex<Option<FileWatcherState>>,
    pub search_index: Mutex<Option<SearchIndex>>,
    pub debounce_map: Arc<Mutex<HashMap<PathBuf, Instant>>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            app_config: RwLock::new(AppConfig::default()),
            settings: RwLock::new(Settings::default()),
            app_data_dir: PathBuf::new(),
            notes_cache: RwLock::new(HashMap::new()),
            file_watcher: Mutex::new(None),
            search_index: Mutex::new(None),
            debounce_map: Arc::new(Mutex::new(HashMap::new())),
        }
    }
}

// Utility: Sanitize filename from title
fn sanitize_filename(title: &str) -> String {
    let sanitized: String = title
        .chars()
        .filter(|c| *c != '\u{00A0}' && *c != '\u{FEFF}')
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '-',
            _ => c,
        })
        .collect();

    let trimmed = sanitized.trim();
    if trimmed.is_empty() || is_effectively_empty(trimmed) {
        "Untitled".to_string()
    } else {
        trimmed.to_string()
    }
}

fn ordinal_suffix(day: u32) -> &'static str {
    match (day % 100, day % 10) {
        (11..=13, _) => "th",
        (_, 1) => "st",
        (_, 2) => "nd",
        (_, 3) => "rd",
        _ => "th",
    }
}

/// Expands template tags in a note name template using local timezone
fn expand_note_name_template(template: &str) -> String {
    use chrono::{Datelike, Local};

    let mut result = template.to_string();

    // Get current time in local timezone
    let now = Local::now();

    // Timestamp tag (Unix timestamp)
    result = result.replace("{timestamp}", &now.timestamp().to_string());

    // Date tags
    result = result.replace("{date}", &now.format("%Y-%m-%d").to_string());
    result = result.replace("{year}", &now.format("%Y").to_string());
    result = result.replace("{month}", &now.format("%m").to_string());
    result = result.replace("{day}", &now.format("%d").to_string());

    // Text-based date tags (English, locale-independent)
    result = result.replace("{monthName}", &now.format("%B").to_string());
    result = result.replace("{monthShort}", &now.format("%b").to_string());
    result = result.replace("{weekday}", &now.format("%A").to_string());
    result = result.replace("{weekdayShort}", &now.format("%a").to_string());
    let day_num = now.day();
    result = result.replace(
        "{dayOrdinal}",
        &format!("{}{}", day_num, ordinal_suffix(day_num)),
    );

    // Time tags (use dash instead of colon for filename safety)
    result = result.replace("{time}", &now.format("%H-%M-%S").to_string());

    // Note: {counter} is handled in create_note function

    result
}

/// Extracts a display title from a note ID (filename)
fn extract_title_from_id(id: &str) -> String {
    // Get last path component (filename)
    let filename = id.rsplit('/').next().unwrap_or(id);

    // Convert to display title (replace dashes/underscores with spaces)
    let title = filename.replace(['-', '_'], " ");

    // Title case
    title
        .split_whitespace()
        .map(|word| {
            let mut chars = word.chars();
            match chars.next() {
                None => String::new(),
                Some(first) => first.to_uppercase().to_string() + chars.as_str(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

// Utility: Check if a string is effectively empty
fn is_effectively_empty(s: &str) -> bool {
    s.chars()
        .all(|c| c.is_whitespace() || c == '\u{00A0}' || c == '\u{FEFF}')
}

/// Strip YAML frontmatter (leading `---` ... `---` block) from content.
fn strip_frontmatter(content: &str) -> &str {
    let trimmed = content.trim_start();
    if trimmed.starts_with("---") {
        // Find the closing --- (skip the opening line)
        if let Some(rest) = trimmed.strip_prefix("---") {
            if let Some(end) = rest.find("\n---") {
                // Skip past closing --- and the newline after it (handle CRLF)
                let after_close = &rest[end + 4..];
                return after_close
                    .strip_prefix("\r\n")
                    .or_else(|| after_close.strip_prefix('\n'))
                    .unwrap_or(after_close);
            }
        }
    }
    content
}

// Utility: Extract title from markdown content
fn extract_title(content: &str) -> String {
    let body = strip_frontmatter(content);
    for line in body.lines() {
        let trimmed = line.trim();
        if let Some(title) = trimmed.strip_prefix("# ") {
            let title = title.trim();
            if !is_effectively_empty(title) {
                return title.to_string();
            }
        }
        if !is_effectively_empty(trimmed) {
            return trimmed.chars().take(50).collect();
        }
    }
    "Untitled".to_string()
}

// Utility: Generate preview from content (strip markdown formatting)
fn generate_preview(content: &str) -> String {
    let body = strip_frontmatter(content);
    // Skip the first line (title), find first non-empty line
    for line in body.lines().skip(1) {
        let trimmed = line.trim();
        if !trimmed.is_empty() {
            let stripped = strip_markdown(trimmed);
            if !stripped.is_empty() {
                return stripped.chars().take(100).collect();
            }
        }
    }
    String::new()
}

// Strip common markdown formatting from text
fn strip_markdown(text: &str) -> String {
    let mut result = text.to_string();

    // Remove heading markers (##, ###, etc.)
    let trimmed = result.trim_start();
    if trimmed.starts_with('#') {
        result = trimmed.trim_start_matches('#').trim_start().to_string();
    }

    // Remove strikethrough (~~text~~) - before other markers
    while let Some(start) = result.find("~~") {
        if let Some(end) = result[start + 2..].find("~~") {
            let inner = &result[start + 2..start + 2 + end];
            result = format!("{}{}{}", &result[..start], inner, &result[start + 4 + end..]);
        } else {
            break;
        }
    }

    // Remove bold (**text** or __text__) - before italic
    while let Some(start) = result.find("**") {
        if let Some(end) = result[start + 2..].find("**") {
            let inner = &result[start + 2..start + 2 + end];
            result = format!("{}{}{}", &result[..start], inner, &result[start + 4 + end..]);
        } else {
            break;
        }
    }
    while let Some(start) = result.find("__") {
        if let Some(end) = result[start + 2..].find("__") {
            let inner = &result[start + 2..start + 2 + end];
            result = format!("{}{}{}", &result[..start], inner, &result[start + 4 + end..]);
        } else {
            break;
        }
    }

    // Remove inline code (`code`)
    while let Some(start) = result.find('`') {
        if let Some(end) = result[start + 1..].find('`') {
            let inner = &result[start + 1..start + 1 + end];
            result = format!("{}{}{}", &result[..start], inner, &result[start + 2 + end..]);
        } else {
            break;
        }
    }

    // Remove images ![alt](url) - must come before links
    let img_re = regex::Regex::new(r"!\[([^\]]*)\]\([^)]+\)").unwrap();
    result = img_re.replace_all(&result, "$1").to_string();

    // Remove links [text](url)
    let link_re = regex::Regex::new(r"\[([^\]]+)\]\([^)]+\)").unwrap();
    result = link_re.replace_all(&result, "$1").to_string();

    // Remove italic (*text* or _text_) - simple approach after bold is removed
    // Match *text* where text doesn't contain *
    while let Some(start) = result.find('*') {
        if let Some(end) = result[start + 1..].find('*') {
            if end > 0 {
                let inner = &result[start + 1..start + 1 + end];
                result = format!("{}{}{}", &result[..start], inner, &result[start + 2 + end..]);
            } else {
                break;
            }
        } else {
            break;
        }
    }
    // Match _text_ where text doesn't contain _
    while let Some(start) = result.find('_') {
        if let Some(end) = result[start + 1..].find('_') {
            if end > 0 {
                let inner = &result[start + 1..start + 1 + end];
                result = format!("{}{}{}", &result[..start], inner, &result[start + 2 + end..]);
            } else {
                break;
            }
        } else {
            break;
        }
    }

    // Remove task list markers
    result = result
        .replace("- [ ] ", "")
        .replace("- [x] ", "")
        .replace("- [X] ", "");

    // Remove list markers at start (-, *, +, 1.)
    let list_re = regex::Regex::new(r"^(\s*[-+*]|\s*\d+\.)\s+").unwrap();
    result = list_re.replace(&result, "").to_string();

    result.trim().to_string()
}

/// Directories to exclude from note discovery and ID resolution (app-internal, always excluded).
const EXCLUDED_DIRS: &[&str] = &[".git", ".scratch", ".obsidian", ".trash", "assets"];

/// Default user-configurable directories to ignore (common build/dependency folders).
const DEFAULT_IGNORED_DIRS: &[&str] = &[
    "node_modules",
    ".next",
    ".nuxt",
    "dist",
    "build",
    "out",
    "target",
    "vendor",
    "__pycache__",
    ".venv",
    "venv",
    ".cache",
    "coverage",
    ".svn",
    ".hg",
    "bower_components",
    ".turbo",
    ".parcel-cache",
];

/// Get the effective ignored directories from settings (or defaults if not customized).
pub(crate) fn get_effective_ignored_dirs(settings: &Settings) -> Vec<String> {
    settings.ignored_patterns.clone().unwrap_or_else(|| {
        DEFAULT_IGNORED_DIRS.iter().map(|s| s.to_string()).collect()
    })
}

/// Filter for WalkDir: skips excluded and user-ignored directories.
fn is_visible_notes_entry(entry: &walkdir::DirEntry, ignored_dirs: &[String]) -> bool {
    if entry.file_type().is_dir() {
        let name = entry.file_name().to_str().unwrap_or("");
        return !EXCLUDED_DIRS.contains(&name) && !ignored_dirs.iter().any(|d| d == name);
    }
    true
}

/// Convert an absolute file path to a note ID (relative path from notes root, no .md extension, POSIX separators).
/// Returns None if the path is outside the root, not a .md file, or in an excluded/ignored directory.
fn id_from_abs_path(notes_root: &Path, file_path: &Path, ignored_dirs: &[String]) -> Option<String> {
    let rel = file_path.strip_prefix(notes_root).ok()?;

    // Skip files inside excluded or ignored directories.
    // Only block specific known dirs so that dot-prefixed *files* like ".foo.md" are still visible.
    for component in rel.parent().unwrap_or(Path::new("")).components() {
        if let std::path::Component::Normal(name) = component {
            let name_str = name.to_str()?;
            if EXCLUDED_DIRS.contains(&name_str) || ignored_dirs.iter().any(|d| d == name_str) {
                return None;
            }
        }
    }

    // Must be a .md file
    if file_path.extension()?.to_str()? != "md" {
        return None;
    }

    // Build ID: relative path without .md suffix, using POSIX separators.
    // Strip .md by converting to string and trimming (avoids with_extension
    // which breaks on stems containing dots like "meeting.2024-01-15.md").
    let rel_str = rel.to_str()?;
    let id = rel_str.strip_suffix(".md")?.replace(std::path::MAIN_SEPARATOR, "/");

    if id.is_empty() {
        None
    } else {
        Some(id)
    }
}

/// Convert a note ID to an absolute file path. Validates against path traversal.
fn abs_path_from_id(notes_root: &Path, id: &str) -> Result<PathBuf, String> {
    if id.contains('\\') {
        return Err("Invalid note ID: backslashes not allowed".to_string());
    }

    let rel = Path::new(id);

    for component in rel.components() {
        match component {
            std::path::Component::ParentDir => {
                return Err("Invalid note ID: parent directory references not allowed".to_string());
            }
            std::path::Component::CurDir => {
                return Err("Invalid note ID: current directory references not allowed".to_string());
            }
            std::path::Component::RootDir | std::path::Component::Prefix(_) => {
                return Err("Invalid note ID: absolute paths not allowed".to_string());
            }
            _ => {}
        }
    }

    // Append ".md" via OsString to avoid with_extension replacing dots in stems
    // (e.g. "meeting.2024-01-15" would become "meeting.md" with with_extension)
    let joined = notes_root.join(rel);
    let mut file_path_os = joined.into_os_string();
    file_path_os.push(".md");
    let file_path = PathBuf::from(file_path_os);

    if !file_path.starts_with(notes_root) {
        return Err("Invalid note ID: path escapes notes folder".to_string());
    }

    Ok(file_path)
}

// Get app config file path (in app data directory)
fn get_app_config_path(app: &AppHandle) -> Result<PathBuf> {
    let app_data = app.path().app_data_dir()?;
    std::fs::create_dir_all(&app_data)?;
    Ok(app_data.join("config.json"))
}

// Get search index path
fn get_search_index_path(app: &AppHandle) -> Result<PathBuf> {
    let app_data = app.path().app_data_dir()?;
    std::fs::create_dir_all(&app_data)?;
    Ok(app_data.join("search_index"))
}

// Load app config from disk (notes folder path)
fn load_app_config(app: &AppHandle) -> AppConfig {
    let path = match get_app_config_path(app) {
        Ok(p) => p,
        Err(_) => return AppConfig::default(),
    };

    if path.exists() {
        std::fs::read_to_string(&path)
            .ok()
            .and_then(|content| serde_json::from_str(&content).ok())
            .unwrap_or_default()
    } else {
        AppConfig::default()
    }
}

// Save app config to disk
fn save_app_config(app: &AppHandle, config: &AppConfig) -> Result<()> {
    let path = get_app_config_path(app)?;
    let content = serde_json::to_string_pretty(config)?;
    std::fs::write(path, content)?;
    Ok(())
}

// Clean up old entries from debounce map (entries older than 5 seconds)
fn cleanup_debounce_map(map: &Mutex<HashMap<PathBuf, Instant>>) {
    let mut map = map.lock().expect("debounce map mutex");
    let now = Instant::now();
    map.retain(|_, last| now.duration_since(*last) < Duration::from_secs(5));
}

// Normalize notes folder path from plain paths and legacy file:// URIs.
fn normalize_notes_folder_path(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("Notes folder path is empty".to_string());
    }

    if trimmed.starts_with("file://") {
        let parsed = url::Url::parse(trimmed)
            .map_err(|e| format!("Invalid file URL for notes folder: {}", e))?;
        return parsed
            .to_file_path()
            .map_err(|_| "Invalid file URL for notes folder".to_string());
    }

    Ok(PathBuf::from(trimmed))
}

/// Shared initialization logic for setting a notes folder.
/// Creates the assets directory, verifies write access, updates config/settings,
/// adds asset protocol scope, and rebuilds the search index.
fn initialize_notes_folder(app: &AppHandle, path_buf: &PathBuf, state: &AppState) -> Result<String, String> {
    let normalized_path = path_buf.to_string_lossy().into_owned();

    // Verify it's a valid directory
    if !path_buf.exists() {
        std::fs::create_dir_all(path_buf).map_err(|e| e.to_string())?;
    }

    // Create assets folder
    let assets = path_buf.join("assets");
    std::fs::create_dir_all(&assets).map_err(|e| e.to_string())?;

    // Verify write access early to avoid later silent failures (without writing files)
    let metadata = std::fs::metadata(path_buf).map_err(|e| e.to_string())?;
    if metadata.permissions().readonly() {
        return Err("Notes folder is not writable".to_string());
    }

    // Load global + folder settings (folder part starts with defaults if none exist)
    let settings = storage::load(&state.app_data_dir, Some(&normalized_path));

    // Update app config
    {
        let mut app_config = state.app_config.write().expect("app_config write lock");
        app_config.notes_folder = Some(normalized_path.clone());
    }

    // Update settings in memory
    {
        let mut current_settings = state.settings.write().expect("settings write lock");
        *current_settings = settings;
    }

    // Save app config to disk
    {
        let app_config = state.app_config.read().expect("app_config read lock");
        save_app_config(app, &app_config).map_err(|e| e.to_string())?;
    }

    // Add notes folder to asset protocol scope so images can be served
    let _ = app.asset_protocol_scope().allow_directory(path_buf, true);

    // Initialize search index
    if let Ok(index_path) = get_search_index_path(app) {
        if let Ok(search_index) = SearchIndex::new(&index_path) {
            let ignored_dirs = {
                let settings = state.settings.read().expect("settings read lock");
                get_effective_ignored_dirs(&settings)
            };
            let _ = search_index.rebuild_index(path_buf, &ignored_dirs);
            let mut index = state.search_index.lock().expect("search index mutex");
            *index = Some(search_index);
        }
    }

    let settings = state.settings.read().expect("settings read lock").clone();
    let _ = app.emit("settings-changed", settings);
    let _ = app.emit("set-notes-folder", Some(&normalized_path));
    Ok(normalized_path)
}

// TAURI COMMANDS

#[tauri::command]
fn get_notes_folder(state: State<AppState>) -> Option<String> {
    state
        .app_config
        .read()
        .expect("app_config read lock")
        .notes_folder
        .clone()
}

#[tauri::command]
fn set_notes_folder(app: AppHandle, path: String, state: State<AppState>) -> Result<(), String> {
    let path_buf = normalize_notes_folder_path(&path)?;
    initialize_notes_folder(&app, &path_buf, &state)?;
    show_main_window(&app);
    Ok(())
}

#[tauri::command]
async fn list_notes(state: State<'_, AppState>) -> Result<Vec<NoteMetadata>, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    let path = PathBuf::from(&folder);
    if !path.exists() {
        return Ok(vec![]);
    }

    let ignored_dirs = {
        let settings = state.settings.read().expect("settings read lock");
        get_effective_ignored_dirs(&settings)
    };

    let path_clone = path.clone();
    let discovered = tokio::task::spawn_blocking(move || {
        use walkdir::WalkDir;
        let mut results: Vec<(String, String, String, i64)> = Vec::new();
        for entry in WalkDir::new(&path_clone)
            .max_depth(10)
            .into_iter()
            .filter_entry(|e| is_visible_notes_entry(e, &ignored_dirs))
            .flatten()
        {
            let file_path = entry.path();
            if !file_path.is_file() {
                continue;
            }
            if let Some(id) = id_from_abs_path(&path_clone, file_path, &ignored_dirs) {
                if let Ok(content) = std::fs::read_to_string(file_path) {
                    let modified = entry
                        .metadata()
                        .ok()
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs() as i64)
                        .unwrap_or(0);
                    let title = extract_title(&content);
                    let preview = generate_preview(&content);
                    results.push((id, title, preview, modified));
                }
            }
        }
        results
    })
    .await
    .map_err(|e| e.to_string())?;

    let mut notes: Vec<NoteMetadata> = discovered
        .into_iter()
        .map(|(id, title, preview, modified)| NoteMetadata {
            id,
            title,
            preview,
            modified,
        })
        .collect();

    // Load pinned note IDs from settings
    let pinned_ids: HashSet<String> = {
        let settings = state.settings.read().expect("settings read lock");
        settings
            .pinned_note_ids
            .as_ref()
            .map(|ids| ids.iter().cloned().collect())
            .unwrap_or_default()
    };

    // Sort: pinned notes first (by date), then unpinned notes (by date)
    notes.sort_by(|a, b| {
        let a_pinned = pinned_ids.contains(&a.id);
        let b_pinned = pinned_ids.contains(&b.id);

        match (a_pinned, b_pinned) {
            (true, false) => std::cmp::Ordering::Less,    // a pinned, b not -> a first
            (false, true) => std::cmp::Ordering::Greater, // b pinned, a not -> b first
            _ => b.modified.cmp(&a.modified),             // both same status -> sort by date (newest first)
        }
    });

    // Update cache efficiently
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        cache.clear();
        for note in &notes {
            cache.insert(note.id.clone(), note.clone());
        }
    }

    Ok(notes)
}

#[tauri::command]
async fn read_note(id: String, state: State<'_, AppState>) -> Result<Note, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    let folder_path = PathBuf::from(&folder);
    let file_path = abs_path_from_id(&folder_path, &id)?;
    if !file_path.exists() {
        return Err("Note not found".to_string());
    }

    let content = fs::read_to_string(&file_path)
        .await
        .map_err(|e| e.to_string())?;
    let metadata = fs::metadata(&file_path)
        .await
        .map_err(|e| e.to_string())?;

    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    Ok(Note {
        id,
        title: extract_title(&content),
        content,
        path: file_path.to_string_lossy().into_owned(),
        modified,
    })
}

#[tauri::command]
async fn save_note(
    id: Option<String>,
    content: String,
    state: State<'_, AppState>,
) -> Result<Note, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };
    let folder_path = PathBuf::from(&folder);

    let title = extract_title(&content);
    let sanitized_leaf = sanitize_filename(&title);

    // Determine the file ID and path, handling renames
    let (final_id, file_path, old_id) = if let Some(existing_id) = id {
        // Preserve directory prefix for notes in subfolders
        let (dir_prefix, desired_id) = if let Some(pos) = existing_id.rfind('/') {
            let prefix = &existing_id[..pos];
            (Some(prefix.to_string()), format!("{}/{}", prefix, sanitized_leaf))
        } else {
            (None, sanitized_leaf.clone())
        };

        let old_file_path = abs_path_from_id(&folder_path, &existing_id)?;

        if existing_id != desired_id {
            let mut new_id = desired_id.clone();
            let mut counter = 1;

            while new_id != existing_id
                && abs_path_from_id(&folder_path, &new_id)
                    .map(|p| p.exists())
                    .unwrap_or(false)
            {
                new_id = if let Some(ref prefix) = dir_prefix {
                    format!("{}/{}-{}", prefix, sanitized_leaf, counter)
                } else {
                    format!("{}-{}", sanitized_leaf, counter)
                };
                counter += 1;
            }

            let new_file_path = abs_path_from_id(&folder_path, &new_id)?;
            (new_id, new_file_path, Some((existing_id, old_file_path)))
        } else {
            (existing_id, old_file_path, None)
        }
    } else {
        // New notes go in root
        let mut new_id = sanitized_leaf.clone();
        let mut counter = 1;

        while abs_path_from_id(&folder_path, &new_id)
            .map(|p| p.exists())
            .unwrap_or(false)
        {
            new_id = format!("{}-{}", sanitized_leaf, counter);
            counter += 1;
        }

        let new_file_path = abs_path_from_id(&folder_path, &new_id)?;
        (new_id, new_file_path, None)
    };

    // Write the file to the new path
    fs::write(&file_path, &content)
        .await
        .map_err(|e| e.to_string())?;

    // Delete old file AFTER successful write (to prevent data loss)
    if let Some((_, ref old_file_path)) = old_id {
        if old_file_path.exists() && *old_file_path != file_path {
            let _ = fs::remove_file(old_file_path).await;
        }
    }

    let metadata = fs::metadata(&file_path)
        .await
        .map_err(|e| e.to_string())?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // Update search index (delete old entry if renamed, then add new)
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            if let Some((ref old_id_str, _)) = old_id {
                let _ = search_index.delete_note(old_id_str);
            }
            let _ = search_index.index_note(&final_id, &title, &content, modified);
        }
    }

    // Update cache (remove old entry if renamed)
    if let Some((ref old_id_str, _)) = old_id {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        cache.remove(old_id_str);
    }

    Ok(Note {
        id: final_id,
        title,
        content,
        path: file_path.to_string_lossy().into_owned(),
        modified,
    })
}

#[tauri::command]
async fn delete_note(id: String, state: State<'_, AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    let folder_path = PathBuf::from(&folder);
    let file_path = abs_path_from_id(&folder_path, &id)?;
    if file_path.exists() {
        fs::remove_file(&file_path)
            .await
            .map_err(|e| e.to_string())?;
    }

    // Update search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let _ = search_index.delete_note(&id);
        }
    }

    // Remove from cache
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        cache.remove(&id);
    }

    Ok(())
}

#[tauri::command]
async fn create_note(target_folder: Option<String>, state: State<'_, AppState>) -> Result<Note, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };
    let folder_path = PathBuf::from(&folder);

    // Get template from settings (default "Untitled")
    let template = {
        let settings = state.settings.read().expect("settings read lock");
        settings
            .default_note_name
            .clone()
            .unwrap_or_else(|| "Untitled".to_string())
    };

    // Expand template tags
    let expanded = expand_note_name_template(&template);

    // Sanitize filename
    let sanitized = sanitize_filename(&expanded);

    // Prepend folder prefix if specified
    let sanitized = if let Some(ref folder_prefix) = target_folder {
        if folder_prefix.is_empty() {
            sanitized
        } else {
            format!("{}/{}", folder_prefix.trim_end_matches('/'), sanitized)
        }
    } else {
        sanitized
    };

    // Handle {counter} tag
    let has_counter = template.contains("{counter}");
    let base_id = if has_counter {
        sanitized.replace("{counter}", "1")
    } else {
        sanitized.clone()
    };

    let mut final_id = base_id.clone();
    let mut counter = if has_counter { 2 } else { 1 };

    // Ensure filename uniqueness
    while abs_path_from_id(&folder_path, &final_id)
        .map(|p| p.exists())
        .unwrap_or(false)
    {
        if has_counter {
            final_id = sanitized.replace("{counter}", &counter.to_string());
        } else {
            final_id = format!("{}-{}", base_id, counter);
        }
        counter += 1;
    }

    // Extract display title from filename
    let display_title = extract_title_from_id(&final_id);

    let content = format!("# {}\n\n", display_title);
    let file_path = abs_path_from_id(&folder_path, &final_id)?;

    // Create parent directories (for templates like {year}/{month}/{day})
    if let Some(parent) = file_path.parent() {
        fs::create_dir_all(parent)
            .await
            .map_err(|e| e.to_string())?;
    }

    fs::write(&file_path, &content)
        .await
        .map_err(|e| e.to_string())?;

    let modified = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // Update search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let _ = search_index.index_note(&final_id, &display_title, &content, modified);
        }
    }

    Ok(Note {
        id: final_id,
        title: display_title,
        content,
        path: file_path.to_string_lossy().into_owned(),
        modified,
    })
}

/// Validate a relative folder path against traversal attacks
const RESERVED_FOLDER_NAMES: &[&str] = &[".git", ".scratch", ".obsidian", ".trash", "assets"];

fn validate_folder_path(path: &str) -> Result<(), String> {
    if path.contains('\\') {
        return Err("Invalid path: backslashes not allowed".to_string());
    }
    if path.is_empty() {
        return Err("Path cannot be empty".to_string());
    }
    let rel = Path::new(path);
    for component in rel.components() {
        match component {
            std::path::Component::ParentDir => {
                return Err("Path traversal not allowed".to_string());
            }
            std::path::Component::CurDir => {
                return Err("Invalid path: current directory references not allowed".to_string());
            }
            std::path::Component::RootDir | std::path::Component::Prefix(_) => {
                return Err("Invalid path: absolute paths not allowed".to_string());
            }
            std::path::Component::Normal(name) => {
                if let Some(name_str) = name.to_str() {
                    if RESERVED_FOLDER_NAMES.contains(&name_str) {
                        return Err(format!("'{}' is a reserved folder name", name_str));
                    }
                }
            }
        }
    }
    Ok(())
}

#[tauri::command]
async fn list_folders(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };
    let folder_path = PathBuf::from(&folder);

    let ignored_dirs = {
        let settings = state.settings.read().expect("settings read lock");
        get_effective_ignored_dirs(&settings)
    };

    let fp = folder_path.clone();
    tokio::task::spawn_blocking(move || {
        let mut folders = Vec::new();
        use walkdir::WalkDir;
        for entry in WalkDir::new(&fp)
            .max_depth(10)
            .into_iter()
            .filter_entry(|e| is_visible_notes_entry(e, &ignored_dirs))
            .flatten()
        {
            if entry.file_type().is_dir() && entry.path() != fp {
                if let Ok(rel) = entry.path().strip_prefix(&fp) {
                    let rel_str = rel.to_string_lossy().replace('\\', "/");
                    if !rel_str.is_empty() {
                        folders.push(rel_str);
                    }
                }
            }
        }
        folders.sort();
        folders
    })
    .await
    .map_err(|e| format!("Failed to list folders: {}", e))
}

#[tauri::command]
async fn create_folder(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    validate_folder_path(&path)?;

    let target = PathBuf::from(&folder).join(path.replace('/', std::path::MAIN_SEPARATOR_STR));

    if !target.starts_with(&folder) {
        return Err("Invalid path: escapes notes folder".to_string());
    }

    fs::create_dir_all(&target)
        .await
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
async fn delete_folder(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    validate_folder_path(&path)?;

    let target = PathBuf::from(&folder).join(path.replace('/', std::path::MAIN_SEPARATOR_STR));

    if !target.starts_with(&folder) {
        return Err("Invalid path: escapes notes folder".to_string());
    }

    if !target.is_dir() {
        return Err("Path is not a directory".to_string());
    }

    // Remove notes from search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let cache = state.notes_cache.read().expect("cache read lock");
            let prefix = format!("{}/", path);
            for note_id in cache.keys() {
                if note_id.starts_with(&prefix) {
                    let _ = search_index.delete_note(note_id);
                }
            }
        }
    }

    // Remove notes from cache
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        let prefix = format!("{}/", path);
        cache.retain(|id, _| !id.starts_with(&prefix));
    }

    fs::remove_dir_all(&target)
        .await
        .map_err(|e| e.to_string())?;

    Ok(())
}

#[tauri::command]
async fn rename_folder(
    old_path: String,
    new_name: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    validate_folder_path(&old_path)?;

    // Sanitize new name (no slashes allowed in the name itself)
    let sanitized_name = new_name
        .replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "-")
        .trim()
        .to_string();
    if sanitized_name.is_empty() {
        return Err("Folder name cannot be empty".to_string());
    }

    let folder_root = PathBuf::from(&folder);
    let old_target = folder_root.join(old_path.replace('/', std::path::MAIN_SEPARATOR_STR));

    if !old_target.starts_with(&folder_root) {
        return Err("Invalid path: escapes notes folder".to_string());
    }
    if !old_target.is_dir() {
        return Err("Path is not a directory".to_string());
    }

    // Build new path: same parent, new name
    let new_target = old_target
        .parent()
        .ok_or("Cannot determine parent directory")?
        .join(&sanitized_name);

    if new_target.exists() {
        return Err("A folder with that name already exists".to_string());
    }

    // Compute old and new path prefixes for updating IDs
    let old_prefix = format!("{}/", old_path);
    let new_path = if old_path.contains('/') {
        let parent = &old_path[..old_path.rfind('/').unwrap()];
        format!("{}/{}", parent, sanitized_name)
    } else {
        sanitized_name.clone()
    };
    let new_prefix = format!("{}/", new_path);

    // Rename on disk
    tokio::fs::rename(&old_target, &new_target)
        .await
        .map_err(|e| e.to_string())?;

    // Update pinned note IDs in settings
    {
        let mut settings = state.settings.write().expect("settings write lock");
        if let Some(ref mut pinned) = settings.pinned_note_ids {
            for id in pinned.iter_mut() {
                if id.starts_with(&old_prefix) {
                    *id = format!("{}{}", new_prefix, &id[old_prefix.len()..]);
                } else if *id == old_path {
                    *id = new_path.clone();
                }
            }
        }
        // Save settings
        let _ = storage::save(&state.app_data_dir, Some(&folder), &settings);
    }

    // Update cache
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        let updates: Vec<(String, String)> = cache
            .keys()
            .filter(|id| id.starts_with(&old_prefix))
            .map(|id| {
                let new_id = format!("{}{}", new_prefix, &id[old_prefix.len()..]);
                (id.clone(), new_id)
            })
            .collect();
        for (old_id, new_id) in updates {
            if let Some(mut meta) = cache.remove(&old_id) {
                meta.id = new_id.clone();
                cache.insert(new_id, meta);
            }
        }
    }

    // Rebuild search index for affected notes
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let ignored_dirs = {
                let settings = state.settings.read().expect("settings read lock");
                get_effective_ignored_dirs(&settings)
            };
            let _ = search_index.rebuild_index(&folder_root, &ignored_dirs);
        }
    }

    Ok(())
}

#[tauri::command]
async fn move_note(
    id: String,
    target_folder: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };
    let folder_root = PathBuf::from(&folder);
    let source_path = abs_path_from_id(&folder_root, &id)?;

    if !source_path.exists() {
        return Err("Note not found".to_string());
    }

    // Extract the filename (leaf) from the note ID
    let leaf = id.rsplit('/').next().unwrap_or(&id);

    // Build new ID
    let new_id = if target_folder.is_empty() {
        leaf.to_string()
    } else {
        validate_folder_path(&target_folder)?;
        format!("{}/{}", target_folder, leaf)
    };

    if new_id == id {
        return Ok(id);
    }

    let dest_path = abs_path_from_id(&folder_root, &new_id)?;

    // Ensure target directory exists
    if let Some(parent) = dest_path.parent() {
        fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
    }

    // Handle collision
    if dest_path.exists() {
        return Err("A note with that name already exists in the target folder".to_string());
    }

    tokio::fs::rename(&source_path, &dest_path)
        .await
        .map_err(|e| e.to_string())?;

    // Update pinned note IDs
    {
        let mut settings = state.settings.write().expect("settings write lock");
        if let Some(ref mut pinned) = settings.pinned_note_ids {
            for pin_id in pinned.iter_mut() {
                if *pin_id == id {
                    *pin_id = new_id.clone();
                }
            }
        }
        let _ = storage::save(&state.app_data_dir, Some(&folder), &settings);
    }

    // Update cache
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        if let Some(mut meta) = cache.remove(&id) {
            meta.id = new_id.clone();
            cache.insert(new_id.clone(), meta);
        }
    }

    // Rebuild search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let ignored_dirs = {
                let settings = state.settings.read().expect("settings read lock");
                get_effective_ignored_dirs(&settings)
            };
            let _ = search_index.rebuild_index(&folder_root, &ignored_dirs);
        }
    }

    Ok(new_id)
}

#[tauri::command]
async fn move_folder(
    path: String,
    target_parent: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    validate_folder_path(&path)?;
    if !target_parent.is_empty() {
        validate_folder_path(&target_parent)?;
    }

    let folder_root = PathBuf::from(&folder);
    let source = folder_root.join(path.replace('/', std::path::MAIN_SEPARATOR_STR));

    if !source.is_dir() {
        return Err("Source is not a directory".to_string());
    }

    // Get folder name
    let name = source
        .file_name()
        .ok_or("Cannot determine folder name")?
        .to_string_lossy()
        .to_string();

    let dest = if target_parent.is_empty() {
        folder_root.join(&name)
    } else {
        folder_root
            .join(target_parent.replace('/', std::path::MAIN_SEPARATOR_STR))
            .join(&name)
    };

    // Prevent moving into itself
    if dest.starts_with(&source) {
        return Err("Cannot move a folder into itself".to_string());
    }

    if dest.exists() {
        return Err("A folder with that name already exists in the target".to_string());
    }

    // Ensure target parent exists
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent).await.map_err(|e| e.to_string())?;
    }

    // Compute old and new path prefixes for updating IDs
    let old_prefix = format!("{}/", path);
    let new_path = if target_parent.is_empty() {
        name.clone()
    } else {
        format!("{}/{}", target_parent, name)
    };
    let new_prefix = format!("{}/", new_path);

    tokio::fs::rename(&source, &dest)
        .await
        .map_err(|e| e.to_string())?;

    // Update pinned note IDs
    {
        let mut settings = state.settings.write().expect("settings write lock");
        if let Some(ref mut pinned) = settings.pinned_note_ids {
            for pin_id in pinned.iter_mut() {
                if pin_id.starts_with(&old_prefix) {
                    *pin_id = format!("{}{}", new_prefix, &pin_id[old_prefix.len()..]);
                }
            }
        }
        let _ = storage::save(&state.app_data_dir, Some(&folder), &settings);
    }

    // Update cache
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        let updates: Vec<(String, String)> = cache
            .keys()
            .filter(|id| id.starts_with(&old_prefix))
            .map(|id| {
                let new_id = format!("{}{}", new_prefix, &id[old_prefix.len()..]);
                (id.clone(), new_id)
            })
            .collect();
        for (old_id, new_id) in updates {
            if let Some(mut meta) = cache.remove(&old_id) {
                meta.id = new_id.clone();
                cache.insert(new_id, meta);
            }
        }
    }

    // Rebuild search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let ignored_dirs = {
                let settings = state.settings.read().expect("settings read lock");
                get_effective_ignored_dirs(&settings)
            };
            let _ = search_index.rebuild_index(&folder_root, &ignored_dirs);
        }
    }

    Ok(())
}

#[tauri::command]
fn get_settings(state: State<AppState>) -> Settings {
    state.settings.read().expect("settings read lock").clone()
}

#[tauri::command]
fn update_settings<R: tauri::Runtime>(
    app: AppHandle<R>,
    new_settings: Settings,
    state: State<AppState>,
) -> Result<(), String> {
    let folder = state
        .app_config
        .read()
        .expect("app_config read lock")
        .notes_folder
        .clone();

    {
        let mut settings = state.settings.write().expect("settings write lock");
        *settings = new_settings;
    }

    let settings = state.settings.read().expect("settings read lock");
    storage::save(&state.app_data_dir, folder.as_deref(), &settings).map_err(|e| e.to_string())?;
    let saved = settings.clone();
    drop(settings);
    let _ = app.emit("settings-changed", saved);
    Ok(())
}

#[tauri::command]
fn update_git_enabled(
    app: AppHandle,
    enabled: Option<bool>,
    expected_folder: String,
    state: State<AppState>,
) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        let folder = app_config.notes_folder.clone().ok_or("Notes folder not set")?;

        if folder != expected_folder {
            return Err("Notes folder changed".to_string());
        }

        folder
    };

    {
        let mut settings = state.settings.write().expect("settings write lock");
        settings.git_enabled = enabled;
    }

    let settings = state.settings.read().expect("settings read lock");
    storage::save(&state.app_data_dir, Some(&folder), &settings).map_err(|e| e.to_string())?;
    let saved = settings.clone();
    drop(settings);
    let _ = app.emit("settings-changed", saved);
    Ok(())
}

#[tauri::command]
async fn write_file(path: String, contents: Vec<u8>) -> Result<(), String> {
    fs::write(&path, contents)
        .await
        .map_err(|_| "Failed to write file".to_string())
}

#[tauri::command]
fn preview_note_name(template: String) -> Result<String, String> {
    let expanded = expand_note_name_template(&template);
    let sanitized = sanitize_filename(&expanded);

    // Show first note name (with counter as 1 if present)
    let preview = if template.contains("{counter}") {
        sanitized.replace("{counter}", "1")
    } else {
        sanitized
    };

    Ok(preview)
}

// Preview mode: file content returned by read_file_direct / save_file_direct
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileContent {
    pub path: String,
    pub content: String,
    pub title: String,
    pub modified: i64,
}

/// Validate a file path for preview mode direct file operations.
/// Ensures the path is a markdown file and resolves symlinks.
fn validate_preview_path(path: &str) -> Result<PathBuf, String> {
    let file_path = PathBuf::from(path);

    // Must have a markdown extension
    match file_path.extension().and_then(|e| e.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown") => {}
        _ => return Err("Only .md and .markdown files are allowed".to_string()),
    }

    // Resolve symlinks to get the real path
    let canonical = file_path
        .canonicalize()
        .map_err(|e| format!("Cannot resolve file path: {}", e))?;

    Ok(canonical)
}

#[tauri::command]
async fn read_file_direct(path: String) -> Result<FileContent, String> {
    let canonical = validate_preview_path(&path)?;

    if !canonical.is_file() {
        return Err(format!("Not a file: {}", path));
    }

    let content = fs::read_to_string(&canonical)
        .await
        .map_err(|_| "Failed to read file".to_string())?;
    let metadata = fs::metadata(&canonical)
        .await
        .map_err(|_| "Failed to read metadata".to_string())?;

    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let title = extract_title(&content);

    Ok(FileContent {
        path,
        content,
        title,
        modified,
    })
}

#[tauri::command]
async fn save_file_direct(path: String, content: String) -> Result<FileContent, String> {
    // For save, the file must already exist (we validate extension + path security)
    let canonical = validate_preview_path(&path)?;

    if !canonical.is_file() {
        return Err(format!("Not a file: {}", path));
    }

    fs::write(&canonical, &content)
        .await
        .map_err(|_| "Failed to write file".to_string())?;

    let metadata = fs::metadata(&canonical)
        .await
        .map_err(|_| "Failed to read metadata".to_string())?;
    let modified = metadata
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    let title = extract_title(&content);

    Ok(FileContent {
        path,
        content,
        title,
        modified,
    })
}

#[tauri::command]
async fn import_file_to_folder(
    app: AppHandle,
    path: String,
    state: State<'_, AppState>,
) -> Result<NoteMetadata, String> {
    let source = validate_preview_path(&path)?;
    if !source.is_file() {
        return Err(format!("Not a file: {}", path));
    }

    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };
    let folder_path = PathBuf::from(&folder);

    // Read the source file content
    let content = fs::read_to_string(&source)
        .await
        .map_err(|_| "Failed to read source file".to_string())?;

    // Derive the note ID from the title (H1 heading), falling back to filename
    let extracted_title = extract_title(&content);
    let base_name = if extracted_title.trim().is_empty() {
        source
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Untitled")
            .to_string()
    } else {
        extracted_title.trim().to_string()
    };
    let base_id = sanitize_filename(&base_name);

    // Atomically create the file and write content via the handle
    let mut final_id = base_id.clone();
    let mut counter = 1;
    loop {
        let candidate = abs_path_from_id(&folder_path, &final_id)?;
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
            .await
        {
            Ok(mut file) => {
                // Flush: a tokio file can still write in the background.
                if file.write_all(content.as_bytes()).await.is_err() || file.flush().await.is_err() {
                    // Clean up the empty file on write failure
                    let _ = fs::remove_file(&candidate).await;
                    return Err("Failed to write file".to_string());
                }
                break;
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                final_id = format!("{}-{}", base_id, counter);
                counter += 1;
            }
            Err(_) => return Err("Failed to create file".to_string()),
        }
    };

    let modified = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);

    // Update search index
    {
        let index = state.search_index.lock().expect("search index mutex");
        if let Some(ref search_index) = *index {
            let _ = search_index.index_note(&final_id, &extracted_title, &content, modified);
        }
    }

    let preview = content
        .lines()
        .skip(1)
        .filter(|l| !l.trim().is_empty())
        .take(3)
        .collect::<Vec<_>>()
        .join(" ");

    let metadata = NoteMetadata {
        id: final_id,
        title: extracted_title,
        preview,
        modified,
    };

    // Update notes cache so fallback search sees the imported note immediately
    {
        let mut cache = state.notes_cache.write().expect("cache write lock");
        cache.insert(metadata.id.clone(), metadata.clone());
    }

    // Tell the main window to select the imported note and focus it
    let _ = app.emit_to("main", "select-note", &metadata.id);
    if let Some(main_window) = app.get_webview_window("main") {
        let _ = main_window.set_focus();
    }

    Ok(metadata)
}

#[tauri::command]
async fn search_notes(query: String, state: State<'_, AppState>) -> Result<Vec<SearchResult>, String> {
    let trimmed_query = query.trim().to_string();
    if trimmed_query.is_empty() {
        return Ok(vec![]);
    }

    // Check if search index is available and use it (scoped to drop lock before await)
    let indexed_result = {
        let index = state.search_index.lock().expect("search index mutex");
        (*index).as_ref().map(|search_index| {
            search_index.search(&trimmed_query, 20).map_err(|e| e.to_string())
        })
    };

    match indexed_result {
        Some(Ok(results)) if !results.is_empty() => Ok(results),
        Some(Ok(_)) => {
            // Tantivy can miss partial/fuzzy matches; fall back to substring search.
            fallback_search(&trimmed_query, &state).await
        }
        Some(Err(e)) => {
            eprintln!("Tantivy search error, falling back to substring search: {}", e);
            fallback_search(&trimmed_query, &state).await
        }
        None => {
            // Fallback to simple search if index not available
            fallback_search(&trimmed_query, &state).await
        }
    }
}

// Fallback search when Tantivy index isn't available - searches title and full content
async fn fallback_search(query: &str, state: &State<'_, AppState>) -> Result<Vec<SearchResult>, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    let folder = match folder {
        Some(f) => f,
        None => return Ok(vec![]),
    };

    // Collect cache data upfront to avoid holding lock during async operations
    let cache_data: Vec<(String, String, String, i64)> = {
        let cache = state.notes_cache.read().expect("cache read lock");
        cache
            .values()
            .map(|note| {
                (
                    note.id.clone(),
                    note.title.clone(),
                    note.preview.clone(),
                    note.modified,
                )
            })
            .collect()
    };

    let folder_path = PathBuf::from(&folder);
    let query_lower = query.to_lowercase();
    let mut results: Vec<SearchResult> = Vec::new();

    for (id, title, preview, modified) in cache_data {
        let title_lower = title.to_lowercase();

        let mut score = 0.0f32;
        if title_lower.contains(&query_lower) {
            score += 50.0;
        }

        // Read file content asynchronously and search in it
        let file_path = match abs_path_from_id(&folder_path, &id) {
            Ok(p) => p,
            Err(_) => continue,
        };
        if let Ok(content) = tokio::fs::read_to_string(&file_path).await {
            let content_lower = content.to_lowercase();
            if content_lower.contains(&query_lower) {
                // Higher score if in title, lower if only in content
                if score == 0.0 {
                    score += 10.0;
                } else {
                    score += 5.0;
                }
            }
        }

        if score > 0.0 {
            results.push(SearchResult {
                id,
                title,
                preview,
                modified,
                score,
            });
        }
    }

    results.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    results.truncate(20);

    Ok(results)
}

// File watcher event payload
#[derive(Clone, Serialize)]
struct FileChangeEvent {
    kind: String,
    path: String,
    changed_ids: Vec<String>,
}

fn setup_file_watcher(
    app: AppHandle,
    notes_folder: &str,
    debounce_map: Arc<Mutex<HashMap<PathBuf, Instant>>>,
) -> Result<FileWatcherState, String> {
    let folder_path = PathBuf::from(notes_folder);
    let notes_root = folder_path.clone();
    let app_handle = app.clone();

    let watcher = RecommendedWatcher::new(
        move |res: Result<notify::Event, notify::Error>| {
            if let Ok(event) = res {
                for path in event.paths.iter() {
                    // Read current ignored patterns from settings
                    let ignored_dirs = if let Some(state) = app_handle.try_state::<AppState>() {
                        let settings = state.settings.read().expect("settings read lock");
                        get_effective_ignored_dirs(&settings)
                    } else {
                        DEFAULT_IGNORED_DIRS.iter().map(|s| s.to_string()).collect()
                    };

                    let note_id = match id_from_abs_path(&notes_root, path, &ignored_dirs) {
                        Some(id) => id,
                        None => continue,
                    };

                    // Debounce with cleanup
                    {
                        let mut map = debounce_map.lock().expect("debounce map mutex");
                        let now = Instant::now();

                        if map.len() > 100 {
                            map.retain(|_, last| now.duration_since(*last) < Duration::from_secs(5));
                        }

                        if let Some(last) = map.get(path) {
                            if now.duration_since(*last) < Duration::from_millis(500) {
                                continue;
                            }
                        }
                        map.insert(path.clone(), now);
                    }

                    let kind = match event.kind {
                        notify::EventKind::Create(_) => "created",
                        notify::EventKind::Modify(_) => "modified",
                        notify::EventKind::Remove(_) => "deleted",
                        // Some backends emit Any for renames or unclassified changes
                        notify::EventKind::Any => "modified",
                        _ => continue,
                    };

                    // Update search index for external file changes
                    if let Some(state) = app_handle.try_state::<AppState>() {
                        let index = state.search_index.lock().expect("search index mutex");
                        if let Some(ref search_index) = *index {
                            match kind {
                                "created" | "modified" => {
                                    match std::fs::read_to_string(path) {
                                        Ok(content) => {
                                            let title = extract_title(&content);
                                            let modified = std::fs::metadata(path)
                                                .ok()
                                                .and_then(|m| m.modified().ok())
                                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                                .map(|d| d.as_secs() as i64)
                                                .unwrap_or(0);
                                            let _ = search_index.index_note(&note_id, &title, &content, modified);
                                        }
                                        Err(_) => {
                                            // File gone between event and read — treat as deletion
                                            if !path.exists() {
                                                let _ = search_index.delete_note(&note_id);
                                            }
                                        }
                                    }
                                }
                                "deleted" => {
                                    let _ = search_index.delete_note(&note_id);
                                }
                                _ => {}
                            }
                        }
                    }

                    // Determine the actual kind for the frontend event
                    // (a "modified" event on a non-existent file is really a delete)
                    let effective_kind = if kind == "modified" && !path.exists() {
                        "deleted"
                    } else {
                        kind
                    };

                    let _ = app_handle.emit(
                        "file-change",
                        FileChangeEvent {
                            kind: effective_kind.to_string(),
                            path: path.to_string_lossy().into_owned(),
                            changed_ids: vec![note_id.clone()],
                        },
                    );
                }
            }
        },
        Config::default(),
    )
    .map_err(|e| e.to_string())?;

    let mut watcher = watcher;

    // Watch the notes folder recursively for .md files in subfolders
    watcher
        .watch(&folder_path, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;

    Ok(FileWatcherState { watcher })
}

#[tauri::command]
fn start_file_watcher(app: AppHandle, state: State<AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    // Clean up debounce map before starting
    cleanup_debounce_map(&state.debounce_map);

    let watcher_state = setup_file_watcher(
        app,
        &folder,
        Arc::clone(&state.debounce_map),
    )?;

    let mut file_watcher = state.file_watcher.lock().expect("file watcher mutex");
    *file_watcher = Some(watcher_state);

    Ok(())
}

#[tauri::command]
fn copy_to_clipboard(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard().write_text(text).map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_clipboard_image(
    base64_data: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    // Guard against empty clipboard payload
    if base64_data.trim().is_empty() {
        return Err("Clipboard data is empty".to_string());
    }

    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    // Decode base64
    let image_data = base64::engine::general_purpose::STANDARD
        .decode(&base64_data)
        .map_err(|_| "Failed to decode base64 image data".to_string())?;

    // Guard against zero-byte files
    if image_data.is_empty() {
        return Err("Decoded image data is empty".to_string());
    }

    // Create assets folder path
    let assets_dir = PathBuf::from(&folder).join("assets");
    fs::create_dir_all(&assets_dir)
        .await
        .map_err(|e| e.to_string())?;

    // Generate unique filename with timestamp
    let timestamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let mut target_name = format!("screenshot-{}.png", timestamp);
    let mut counter = 1;
    let mut target_path = assets_dir.join(&target_name);

    while target_path.exists() {
        target_name = format!("screenshot-{}-{}.png", timestamp, counter);
        target_path = assets_dir.join(&target_name);
        counter += 1;
    }

    // Write the file
    fs::write(&target_path, &image_data)
        .await
        .map_err(|_| "Failed to write image".to_string())?;

    // Return relative path
    Ok(format!("assets/{}", target_name))
}

#[tauri::command]
async fn copy_image_to_assets(
    source_path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    let source = PathBuf::from(&source_path);
    if !source.exists() {
        return Err("Source image file does not exist".to_string());
    }

    // Get file extension
    let extension = source
        .extension()
        .and_then(|e| e.to_str())
        .ok_or("Invalid file extension")?;

    const ALLOWED_IMAGE_EXTENSIONS: &[&str] = &[
        "jpg", "jpeg", "png", "gif", "webp", "svg", "bmp", "tiff", "tif", "ico", "avif",
    ];
    let ext_lower = extension.to_lowercase();
    if !ALLOWED_IMAGE_EXTENSIONS.contains(&ext_lower.as_str()) {
        return Err("Only image files can be copied to assets".to_string());
    }

    // Get original filename (without extension)
    let original_name = source
        .file_stem()
        .and_then(|n| n.to_str())
        .unwrap_or("image");

    // Sanitize the filename
    let sanitized_name = sanitize_filename(original_name);

    // Create assets folder path
    let assets_dir = PathBuf::from(&folder).join("assets");
    fs::create_dir_all(&assets_dir)
        .await
        .map_err(|e| e.to_string())?;

    // Generate unique filename
    let mut target_name = format!("{}.{}", sanitized_name, extension);
    let mut counter = 1;
    let mut target_path = assets_dir.join(&target_name);

    while target_path.exists() {
        target_name = format!("{}-{}.{}", sanitized_name, counter, extension);
        target_path = assets_dir.join(&target_name);
        counter += 1;
    }

    // Copy the file
    fs::copy(&source, &target_path)
        .await
        .map_err(|_| "Failed to copy image".to_string())?;

    // Return both relative path and filename for frontend to construct the URL
    Ok(format!("assets/{}", target_name))
}

#[tauri::command]
fn rebuild_search_index(state: State<AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config
            .notes_folder
            .clone()
            .ok_or("Notes folder not set")?
    };

    let ignored_dirs = {
        let settings = state.settings.read().expect("settings read lock");
        get_effective_ignored_dirs(&settings)
    };

    let index = state.search_index.lock().expect("search index mutex");
    match index.as_ref() {
        Some(search_index) => search_index
            .rebuild_index(&PathBuf::from(&folder), &ignored_dirs)
            .map_err(|e| e.to_string()),
        None => Err("Search index not initialized".to_string()),
    }
}

#[tauri::command]
fn get_default_ignored_patterns() -> Vec<String> {
    DEFAULT_IGNORED_DIRS.iter().map(|s| s.to_string()).collect()
}

// UI helper commands - wrap Tauri plugins for consistent invoke-based API

#[tauri::command]
async fn open_folder_dialog(
    app: AppHandle,
    default_path: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    // Run blocking dialog on a separate thread to avoid blocking the async runtime
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut builder = app.dialog().file().set_can_create_directories(true);

        if let Some(path) = default_path {
            builder = builder.set_directory(path);
        }

        builder.blocking_pick_folder()
    })
    .await
    .map_err(|e| format!("Dialog task failed: {}", e))?;

    Ok(result.map(|p| p.to_string()))
}

#[tauri::command]
async fn open_in_file_manager(path: String) -> Result<(), String> {
    let path_buf = PathBuf::from(&path);
    if !path_buf.exists() || !path_buf.is_dir() {
        return Err("Path does not exist or is not a directory".to_string());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "windows")]
    {
        let windows_path = path.replace("/", "\\");
        std::process::Command::new("explorer")
            .arg(&windows_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    {
        return Err("Unsupported platform".to_string());
    }

    Ok(())
}

#[tauri::command]
async fn open_url_safe(url: String) -> Result<(), String> {
    // Validate URL scheme - only allow http, https, mailto
    let parsed = url::Url::parse(&url).map_err(|e| format!("Invalid URL: {}", e))?;

    match parsed.scheme() {
        "http" | "https" | "mailto" => {}
        scheme => {
            return Err(format!(
                "URL scheme '{}' is not allowed. Only http, https, and mailto are permitted.",
                scheme
            ))
        }
    }

    // Use system opener
    open::that(&url).map_err(|e| format!("Failed to open URL: {}", e))
}

// Git commands - run blocking git operations off the main thread

#[tauri::command]
async fn git_is_available() -> bool {
    tauri::async_runtime::spawn_blocking(git::is_available)
        .await
        .unwrap_or(false)
}

#[tauri::command]
async fn git_get_status(state: State<'_, AppState>) -> Result<git::GitStatus, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::get_status(&PathBuf::from(path))
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitStatus::default()),
    }
}

#[tauri::command]
async fn git_init_repo(state: State<'_, AppState>) -> Result<(), String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone().ok_or("Notes folder not set")?
    };

    tauri::async_runtime::spawn_blocking(move || {
        git::git_init(&PathBuf::from(folder))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn git_commit(message: String, state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::commit_all(&PathBuf::from(path), &message)
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_push(state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::push(&PathBuf::from(path))
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_fetch(state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::fetch(&PathBuf::from(path))
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_pull(state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::pull(&PathBuf::from(path))
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_add_remote(url: String, state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::add_remote(&PathBuf::from(path), &url)
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_set_remote_url(url: String, state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::set_remote_url(&PathBuf::from(path), &url)
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_remove_remote(state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                git::remove_remote(&PathBuf::from(path))
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

#[tauri::command]
async fn git_push_with_upstream(state: State<'_, AppState>) -> Result<git::GitResult, String> {
    let folder = {
        let app_config = state.app_config.read().expect("app_config read lock");
        app_config.notes_folder.clone()
    };

    match folder {
        Some(path) => {
            tauri::async_runtime::spawn_blocking(move || {
                // Get current branch first
                let status = git::get_status(&PathBuf::from(&path));
                match status.current_branch {
                    Some(branch) => {
                        if !branch
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'))
                        {
                            return git::GitResult {
                                success: false,
                                message: None,
                                error: Some("Invalid branch name".to_string()),
                            };
                        }
                        git::push_with_upstream(&PathBuf::from(&path), &branch)
                    }
                    None => git::GitResult {
                        success: false,
                        message: None,
                        error: Some("No current branch found".to_string()),
                    },
                }
            })
            .await
            .map_err(|e| e.to_string())
        }
        None => Ok(git::GitResult {
            success: false,
            message: None,
            error: Some("Notes folder not set".to_string()),
        }),
    }
}

// Check if Claude CLI is installed
fn get_expanded_path() -> String {
    let system_path = std::env::var("PATH").unwrap_or_default();
    let home = std::env::var("HOME").unwrap_or_else(|_| String::new());

    if home.is_empty() {
        return system_path;
    }

    // Common locations for node-installed CLIs (nvm, volta, fnm, mise, homebrew, global npm)
    let candidate_dirs = vec![
        format!("{home}/.nvm/versions/node"),
        format!("{home}/.fnm/node-versions"),
        format!("{home}/.local/share/mise/installs/node"),
    ];
    let static_dirs = vec![
        format!("{home}/.bun/bin"),
        format!("{home}/.volta/bin"),
        format!("{home}/.local/bin"),
        "/usr/local/bin".to_string(),
        "/opt/homebrew/bin".to_string(),
    ];

    let mut expanded = Vec::new();

    // Prefer well-known static locations (e.g. ~/.local/bin for native CLI installs)
    for dir in static_dirs {
        expanded.push(dir);
    }

    // Then scan nvm/fnm node version dirs containing a bin/ folder
    for base in &candidate_dirs {
        if let Ok(entries) = std::fs::read_dir(base) {
            for entry in entries.flatten() {
                let bin_path = entry.path().join("bin");
                if bin_path.exists() {
                    expanded.push(bin_path.to_string_lossy().to_string());
                }
            }
        }
    }

    expanded.push(system_path);
    expanded.join(":")
}

/// Create a `Command` that hides the console window on Windows.
fn no_window_cmd(program: &str) -> std::process::Command {
    let cmd = std::process::Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = cmd;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd
    }
    #[cfg(not(target_os = "windows"))]
    {
        cmd
    }
}

fn check_cli_exists(command_name: &str, path: &str) -> Result<bool, String> {
    let which_cmd = if cfg!(target_os = "windows") {
        "where"
    } else {
        "which"
    };

    let check_output = no_window_cmd(which_cmd)
        .arg(command_name)
        .env("PATH", path)
        .output()
        .map_err(|e| format!("Failed to check for {} CLI: {}", command_name, e))?;

    Ok(check_output.status.success())
}

/// Marker comment embedded in CLI wrapper scripts installed by Itch.
/// Used to identify and validate our own wrapper before modifying or removing it.
#[cfg(target_os = "macos")]
const ITCH_CLI_MARKER: &str = "# ITCH_CLI_WRAPPER";

/// Returns the path where the CLI script should be installed (macOS only).
/// Checks PATH for Homebrew bin first, then falls back to architecture detection.
/// Apple Silicon: /opt/homebrew/bin/itch
/// Intel: /usr/local/bin/itch
#[cfg(target_os = "macos")]
fn cli_target_path() -> PathBuf {
    // Check if the user's PATH contains /opt/homebrew/bin (Homebrew on Apple Silicon)
    if let Ok(path_var) = std::env::var("PATH") {
        if path_var.split(':').any(|p| p == "/opt/homebrew/bin") {
            return PathBuf::from("/opt/homebrew/bin/itch");
        }
    }
    // Fall back to architecture detection
    if std::env::consts::ARCH == "aarch64" {
        return PathBuf::from("/opt/homebrew/bin/itch");
    }
    PathBuf::from("/usr/local/bin/itch")
}

#[tauri::command]
fn get_cli_status() -> Result<CliStatus, String> {
    #[cfg(not(target_os = "macos"))]
    return Ok(CliStatus { supported: false, installed: false, path: None });

    #[cfg(target_os = "macos")]
    {
        let target = cli_target_path();
        if !target.exists() && target.symlink_metadata().is_err() {
            return Ok(CliStatus { supported: true, installed: false, path: None });
        }
        // Verify this is our wrapper (has marker) and points to the current binary
        let content = std::fs::read_to_string(&target).unwrap_or_default();
        if !content.contains(ITCH_CLI_MARKER) {
            // Foreign binary at this path — don't claim it as ours
            return Ok(CliStatus { supported: true, installed: false, path: None });
        }
        let current_exe = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        if !current_exe.is_empty() && !content.contains(&current_exe) {
            // Our wrapper but points to a moved/deleted binary — needs reinstall
            return Ok(CliStatus { supported: true, installed: false, path: None });
        }
        Ok(CliStatus {
            supported: true,
            installed: true,
            path: Some(target.to_string_lossy().into_owned()),
        })
    }
}

#[tauri::command]
fn install_cli() -> Result<String, String> {
    #[cfg(not(target_os = "macos"))]
    return Err("CLI install is only supported on macOS".to_string());

    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;

        let target = cli_target_path();

        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory {}: {}", parent.display(), e))?;
        }

        if target.exists() || target.symlink_metadata().is_ok() {
            // Only remove if it's our wrapper (contains marker)
            let content = std::fs::read_to_string(&target).unwrap_or_default();
            if !content.contains(ITCH_CLI_MARKER) {
                return Err(format!(
                    "A different 'itch' command already exists at {}. Remove it manually to install the Itch CLI.",
                    target.display()
                ));
            }
            std::fs::remove_file(&target)
                .map_err(|e| format!("Failed to remove existing file: {}", e))?;
        }

        let exe_path = std::env::current_exe()
            .map_err(|e| format!("Cannot find exe path: {}", e))?;

        // Shell-escape the exe path using single quotes to prevent
        // interpretation of $, `, ", and other metacharacters.
        let exe_str = exe_path.to_string_lossy();
        let escaped_exe = format!("'{}'", exe_str.replace('\'', "'\\''"));

        // Write a wrapper script that launches the binary in the background so
        // the terminal is not blocked waiting for the GUI app to exit.
        let script = format!(
            "#!/bin/sh\n{}\nnohup {} \"$@\" >/dev/null 2>&1 &\n",
            ITCH_CLI_MARKER,
            escaped_exe
        );
        std::fs::write(&target, script.as_bytes())
            .map_err(|e| format!("Failed to write CLI script: {}", e))?;

        let mut perms = std::fs::metadata(&target)
            .map_err(|e| format!("Failed to read permissions: {}", e))?
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&target, perms)
            .map_err(|e| format!("Failed to set permissions: {}", e))?;

        Ok(target.to_string_lossy().into_owned())
    }
}

#[tauri::command]
fn uninstall_cli() -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    return Ok(());

    #[cfg(target_os = "macos")]
    {
        let target = cli_target_path();
        if target.exists() || target.symlink_metadata().is_ok() {
            let content = std::fs::read_to_string(&target).unwrap_or_default();
            if !content.contains(ITCH_CLI_MARKER) {
                return Err(format!(
                    "File at {} was not installed by Itch. Refusing to remove.",
                    target.display()
                ));
            }
            std::fs::remove_file(&target)
                .map_err(|e| format!("Failed to remove CLI script: {}", e))?;
        }
        Ok(())
    }
}

/// Check if a markdown file is inside the configured notes folder.
/// If so, emit a "select-note" event to the main window and focus it, returning true.
/// Returns false on any failure so callers can fall back to create_preview_window.
fn try_select_in_notes_folder(app: &AppHandle, path: &Path) -> bool {
    let state = match app.try_state::<AppState>() {
        Some(s) => s,
        None => return false,
    };

    let notes_folder = state
        .app_config
        .read()
        .expect("app_config read lock")
        .notes_folder
        .clone();

    let folder = match notes_folder {
        Some(f) => f,
        None => return false,
    };

    let folder_path = PathBuf::from(&folder);
    let (canonical_file, canonical_folder) = match (path.canonicalize(), folder_path.canonicalize())
    {
        (Ok(f), Ok(d)) => (f, d),
        _ => return false,
    };

    if !canonical_file.starts_with(&canonical_folder) {
        return false;
    }

    let ignored_dirs = {
        let settings = state.settings.read().expect("settings read lock");
        get_effective_ignored_dirs(&settings)
    };

    let note_id = match id_from_abs_path(&canonical_folder, &canonical_file, &ignored_dirs) {
        Some(id) => id,
        None => return false,
    };

    let _ = app.emit_to("main", "select-note", note_id);
    if let Some(main_window) = app.get_webview_window("main") {
        let _ = main_window.show();
        let _ = main_window.set_focus();
    }
    true
}

/// Check if a file extension is a supported markdown extension.
fn is_markdown_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| {
            let lower = s.to_ascii_lowercase();
            lower == "md" || lower == "markdown"
        })
        .unwrap_or(false)
}

// Preview mode: create a lightweight window for editing a single file
fn create_preview_window<R: tauri::Runtime>(
    app: &AppHandle<R>,
    file_path: &str,
) -> Result<(), String> {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let mut hasher = DefaultHasher::new();
    file_path.hash(&mut hasher);
    let label = format!("preview-{:x}", hasher.finish());

    // If window already exists for this file, focus it
    if let Some(window) = app.get_webview_window(&label) {
        window.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }

    build_file_window(app, &label, file_path, false)
}

/// Build a file window. An untitled file shows its name without the extension, like
/// "Untitled", and the frontend asks where to save it.
fn build_file_window<R: tauri::Runtime>(
    app: &AppHandle<R>,
    label: &str,
    file_path: &str,
    untitled: bool,
) -> Result<(), String> {
    // Extract filename for the window title
    let path = Path::new(file_path);
    let filename = if untitled { path.file_stem() } else { path.file_name() }
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "Preview".to_string());

    // Add the file's folder to asset protocol scope so relative images can be served
    if let Some(folder) = path.parent() {
        let _ = app.asset_protocol_scope().allow_directory(folder, true);
    }

    let encoded_path = urlencoding::encode(file_path);
    let mut url = format!("index.html?mode=preview&file={}", encoded_path);
    if untitled {
        url.push_str("&untitled");
    }

    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App(url.into()))
        .title(format!("{} — Itch", filename))
        .inner_size(800.0, 600.0)
        .min_inner_size(400.0, 300.0)
        .resizable(true)
        .decorations(true);

    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);

    builder
        .build()
        .map_err(|e| format!("Failed to create preview window: {}", e))?;

    Ok(())
}

#[tauri::command]
async fn open_settings_window<R: tauri::Runtime>(app: AppHandle<R>) -> Result<(), String> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let handle = app.clone();
    // Serialize creation on the UI thread so simultaneous requests reuse one window.
    app.run_on_main_thread(move || {
        let result = (|| {
            if let Some(window) = handle.get_webview_window("settings") {
                // The frontend focuses the window only after its theme is ready.
                return window.emit("focus-settings", ()).map_err(|e| e.to_string());
            }
            let builder = WebviewWindowBuilder::new(
                &handle,
                "settings",
                WebviewUrl::App("index.html?mode=settings".into()),
            )
            .title("Settings — Itch")
            .inner_size(960.0, 680.0)
            .min_inner_size(700.0, 480.0)
            .visible(false);

            #[cfg(target_os = "macos")]
            let builder = builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true);

            builder.build().map_err(|e| e.to_string())?;
            Ok(())
        })();
        let _ = sender.send(result);
    })
    .map_err(|e| e.to_string())?;
    receiver.await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn show_settings_window<R: tauri::Runtime>(
    window: tauri::WebviewWindow<R>,
    background: tauri::window::Color,
) -> Result<(), String> {
    window
        .set_background_color(Some(background))
        .map_err(|e| e.to_string())?;
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

fn show_main_window(app: &AppHandle) {
    if let Some(main_window) = app.get_webview_window("main") {
        let _ = main_window.show();
        let _ = main_window.set_focus();
    }
}

/// Add a file to the recent files list and save the app config.
fn remember_recent_file(app: &AppHandle, canonical_path: &Path) {
    let state = app.state::<AppState>();
    let mut app_config = state.app_config.write().expect("app_config write lock");
    storage::push_recent_file(
        &mut app_config.recent_files,
        canonical_path.to_string_lossy().into_owned(),
    );
    if let Err(e) = save_app_config(app, &app_config) {
        eprintln!("Failed to save recent files: {}", e);
    }
}

/// Open a markdown file: select it when it is a note in the library, else open it in a
/// file window. Returns true when a file window was opened.
/// Without a library (no notes folder and no connection), the main window only shows the
/// start screen, so it is hidden.
fn open_markdown_file(app: &AppHandle, path: &Path) -> Result<bool, String> {
    if try_select_in_notes_folder(app, path) {
        return Ok(false);
    }

    let canonical = path
        .canonicalize()
        .map_err(|e| format!("Cannot resolve file path: {}", e))?;
    create_preview_window(app, &canonical.to_string_lossy())?;
    remember_recent_file(app, &canonical);
    hide_start_screen(app);
    Ok(true)
}

fn has_notes_folder(app: &AppHandle) -> bool {
    app.state::<AppState>()
        .app_config
        .read()
        .expect("app_config read lock")
        .notes_folder
        .is_some()
}

/// The main window shows a library: the notes folder, the connections, or both.
fn has_library(app: &AppHandle) -> bool {
    has_notes_folder(app) || connections::has_connections(app)
}

/// Without a library (no notes folder and no connection), the main window only shows the
/// start screen: hide it when a file window opens.
fn hide_start_screen(app: &AppHandle) {
    if !has_library(app) {
        if let Some(main_window) = app.get_webview_window("main") {
            let _ = main_window.hide();
        }
    }
}

// Async: creating a window in a sync command can deadlock on Windows.
#[tauri::command]
async fn open_file_preview(app: AppHandle, path: String) -> Result<(), String> {
    let file_path = PathBuf::from(&path);
    if !is_markdown_extension(&file_path) || !file_path.is_file() {
        return Err(format!("Not a markdown file: {}", path));
    }

    open_markdown_file(&app, &file_path)?;
    Ok(())
}

/// Write a markdown file at a path from the save dialog. Returns the path of the file.
async fn write_markdown_file(path: &Path, content: &str) -> Result<PathBuf, String> {
    // The save dialog asked before it gave an existing path, so that file can be replaced.
    // Some Linux dialogs do not add the extension; the file with the added extension
    // was not confirmed, so it must not exist yet.
    let confirmed = is_markdown_extension(path);
    let file_path = if confirmed {
        path.to_path_buf()
    } else {
        let mut with_extension = path.as_os_str().to_owned();
        with_extension.push(".md");
        PathBuf::from(with_extension)
    };

    let mut options = fs::OpenOptions::new();
    options.write(true);
    if confirmed {
        options.create(true).truncate(true);
    } else {
        options.create_new(true);
    }
    let mut file = options
        .open(&file_path)
        .await
        .map_err(|e| format!("Cannot create file: {}", e))?;
    file.write_all(content.as_bytes())
        .await
        .map_err(|e| format!("Cannot write file: {}", e))?;
    // A tokio file can write in the background after `write_all`: wait for it,
    // so the file has the text when the window opens it.
    file.flush()
        .await
        .map_err(|e| format!("Cannot write file: {}", e))?;
    Ok(file_path)
}

// Untitled files: new files that the user did not save in a place yet. They stay in
// the app data until the user saves or discards them.
const UNTITLED_LABEL_PREFIX: &str = "preview-untitled-";

/// The number of the last untitled window, for unique window labels.
static UNTITLED_WINDOWS: AtomicU32 = AtomicU32::new(0);

/// True while the app quits: it closes the untitled windows one by one, and each one
/// can ask to save. The frontend calls `cancel_quit` when the user keeps one open.
#[derive(Default)]
struct Quitting(AtomicBool);

/// True when the app starts again after the quit, to use an installed update.
#[derive(Default)]
struct Restarting(AtomicBool);

fn untitled_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|dir| dir.join("untitled"))
        .map_err(|e| e.to_string())
}

/// Create an empty markdown file with a free name: "Untitled.md", "Untitled 2.md", ...
fn create_untitled_in(dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("Cannot create folder: {}", e))?;
    let mut number = 1;
    loop {
        let name = match number {
            1 => "Untitled.md".to_string(),
            n => format!("Untitled {}.md", n),
        };
        let path = dir.join(name);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(_) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => number += 1,
            Err(e) => return Err(format!("Cannot create file: {}", e)),
        }
    }
}

/// The canonical path of a file in `dir`, or an error for a file in another folder.
fn file_in_dir(dir: &Path, path: &str) -> Result<PathBuf, String> {
    let file = Path::new(path)
        .canonicalize()
        .map_err(|e| format!("Cannot resolve file path: {}", e))?;
    let dir = dir
        .canonicalize()
        .map_err(|e| format!("Cannot resolve folder: {}", e))?;
    if file.parent() == Some(dir.as_path()) {
        Ok(file)
    } else {
        Err(format!("Not an untitled file: {}", path))
    }
}

/// The folder of the AI chats about `file`.
fn file_chats(app: &AppHandle, file: &Path) -> PathBuf {
    let app_data = &app.state::<AppState>().app_data_dir;
    ai::chats::file_chats_dir(app_data, &file.to_string_lossy())
}

/// Create an untitled file and open it in a file window.
fn open_untitled_file(app: &AppHandle) -> Result<(), String> {
    let path = create_untitled_in(&untitled_dir(app)?)?;
    let path = path
        .canonicalize()
        .map_err(|e| format!("Cannot resolve file path: {}", e))?;
    // A new file has no chats, also when an old untitled file had its name.
    // Without that, no new file: it would show the old chats.
    if let Err(e) = ai::chats::delete_chats(&file_chats(app, &path)) {
        let _ = std::fs::remove_file(&path);
        return Err(e);
    }
    let number = UNTITLED_WINDOWS.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("{}{}", UNTITLED_LABEL_PREFIX, number);
    build_file_window(app, &label, &path.to_string_lossy(), true)?;
    hide_start_screen(app);
    Ok(())
}

// Async: creating a window in a sync command can deadlock on Windows.
#[tauri::command]
async fn create_untitled_file(app: AppHandle) -> Result<(), String> {
    open_untitled_file(&app)
}

/// Move an untitled file to a path from the save dialog. The window stays open and
/// edits the file at its new path.
#[tauri::command]
async fn save_untitled_file(
    app: AppHandle,
    window: tauri::WebviewWindow,
    source: String,
    path: String,
) -> Result<FileContent, String> {
    let source = file_in_dir(&untitled_dir(&app)?, &source)?;
    let source_chats = file_chats(&app, &source);
    let content = fs::read_to_string(&source)
        .await
        .map_err(|e| format!("Cannot read file: {}", e))?;
    let target = write_markdown_file(Path::new(&path), &content)
        .await?
        .canonicalize()
        .map_err(|e| format!("Cannot resolve file path: {}", e))?;
    // The user can select the untitled file itself in the save dialog
    if target != source {
        let _ = fs::remove_file(&source).await;
        // The chats of the file go with it.
        if let Err(e) = ai::chats::move_chats(&source_chats, &file_chats(&app, &target)) {
            eprintln!("{e}");
        }
    }

    if let Some(folder) = target.parent() {
        let _ = app.asset_protocol_scope().allow_directory(folder, true);
    }
    if let Some(name) = target.file_name() {
        let _ = window.set_title(&format!("{} — Itch", name.to_string_lossy()));
    }
    remember_recent_file(&app, &target);
    read_file_direct(target.to_string_lossy().into_owned()).await
}

/// Delete an untitled file that the user does not want to save.
#[tauri::command]
async fn discard_untitled_file(app: AppHandle, path: String) -> Result<(), String> {
    let file = file_in_dir(&untitled_dir(&app)?, &path)?;
    let chats = file_chats(&app, &file);
    fs::remove_file(file)
        .await
        .map_err(|e| format!("Cannot delete file: {}", e))?;
    // Its chats go too. A failure only leaves them until a new file takes the name.
    if let Err(e) = ai::chats::delete_chats(&chats) {
        eprintln!("{e}");
    }
    Ok(())
}

#[tauri::command]
fn cancel_quit(quitting: State<Quitting>, restarting: State<Restarting>) {
    quitting.0.store(false, Ordering::SeqCst);
    restarting.0.store(false, Ordering::SeqCst);
}

/// Quit like the Quit menu item, then start the app again.
#[tauri::command]
fn restart_app(app: AppHandle) {
    app.state::<Restarting>().0.store(true, Ordering::SeqCst);
    app.state::<Quitting>().0.store(true, Ordering::SeqCst);
    close_next_untitled_or_exit(&app, "");
}

/// Close the next untitled window, so that it can ask to save, or quit (or restart)
/// when none is left. `closed` is the label of a window that is closing now.
fn close_next_untitled_or_exit(app: &AppHandle, closed: &str) {
    let next = app
        .webview_windows()
        .into_iter()
        .find(|(label, _)| label.starts_with(UNTITLED_LABEL_PREFIX) && label != closed);
    match next {
        Some((_, window)) => {
            let _ = window.set_focus();
            let _ = window.close();
        }
        None if app.state::<Restarting>().0.load(Ordering::SeqCst) => app.request_restart(),
        None => app.exit(0),
    }
}

/// The app menu with File > New File and Save, and a Quit that asks about untitled files.
#[cfg(target_os = "macos")]
fn app_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};

    let menu = Menu::default(app)?;
    let submenus: Vec<_> = menu
        .items()?
        .into_iter()
        .filter_map(|item| item.as_submenu().cloned())
        .collect();
    // The first submenu is the app menu, which ends with Quit
    if let Some(app_submenu) = submenus.first() {
        let count = app_submenu.items()?.len();
        if count > 0 {
            app_submenu.remove_at(count - 1)?;
        }
        let quit_text = format!("Quit {}", app.package_info().name);
        app_submenu.append(&MenuItem::with_id(app, "quit", quit_text, true, Some("CmdOrCtrl+Q"))?)?;
    }
    if let Some(file_submenu) = submenus.iter().find(|s| s.text().is_ok_and(|t| t == "File")) {
        file_submenu.insert_items(
            &[
                &MenuItem::with_id(app, "new-file", "New File", true, Some("CmdOrCtrl+N"))?,
                &MenuItem::with_id(app, "save-file", "Save", true, Some("CmdOrCtrl+S"))?,
                &PredefinedMenuItem::separator(app)?,
            ],
            0,
        )?;
    }
    Ok(menu)
}

/// Menu items. The webview handles the shortcuts first; it does not handle them in all
/// windows, and the user can click the items.
fn handle_menu_event(app: &AppHandle, id: &str) {
    let focused = app
        .webview_windows()
        .into_values()
        .find(|window| window.is_focused().unwrap_or(false));
    match id {
        "new-file" => {
            // With a notes folder, a new file is a new note, like Cmd+N
            if focused.is_some_and(|w| w.label() == "main") && has_notes_folder(app) {
                let _ = app.emit_to("main", "new-note", ());
            } else if let Err(e) = open_untitled_file(app) {
                eprintln!("Failed to create file: {}", e);
            }
        }
        "save-file" => {
            if let Some(window) = focused {
                let _ = app.emit_to(window.label(), "save-file", ());
            }
        }
        "quit" => {
            app.state::<Quitting>().0.store(true, Ordering::SeqCst);
            close_next_untitled_or_exit(app, "");
        }
        _ => {}
    }
}

/// Recently opened files that still exist, most recent first.
#[tauri::command]
fn get_recent_files(state: State<AppState>) -> Vec<String> {
    let app_config = state.app_config.read().expect("app_config read lock");
    app_config
        .recent_files
        .iter()
        .filter(|path| Path::new(path).is_file())
        .cloned()
        .collect()
}

/// Close the library: forget the notes folder and go back to the start screen.
#[tauri::command]
fn close_notes_folder(app: AppHandle, state: State<AppState>) -> Result<(), String> {
    {
        let mut app_config = state.app_config.write().expect("app_config write lock");
        app_config.notes_folder = None;
        save_app_config(&app, &app_config).map_err(|e| e.to_string())?;
    }

    *state.settings.write().expect("settings write lock") = storage::load(&state.app_data_dir, None);
    *state.file_watcher.lock().expect("file watcher mutex") = None;
    *state.search_index.lock().expect("search index mutex") = None;
    state.notes_cache.write().expect("cache write lock").clear();
    let settings = state.settings.read().expect("settings read lock").clone();
    let _ = app.emit("settings-changed", settings);
    let _ = app.emit("set-notes-folder", Option::<String>::None);
    Ok(())
}

// Resolve CLI arguments (skipping the program name and flags) to absolute paths.
fn cli_paths(args: &[String], cwd: &str) -> Vec<PathBuf> {
    args.iter()
        .skip(1)
        .filter(|arg| !arg.starts_with('-'))
        .map(|arg| {
            if PathBuf::from(arg).is_absolute() {
                PathBuf::from(arg)
            } else {
                PathBuf::from(cwd).join(arg)
            }
        })
        .collect()
}

/// Open launch paths: markdown files open in file windows (or in the library), and a
/// directory becomes the notes folder. Returns true when the main window must be shown:
/// when no file window opened, or when the library was used.
fn open_paths(app: &AppHandle, paths: &[PathBuf]) -> bool {
    let mut opened_file_window = false;
    let mut used_library = false;

    for path in paths {
        if is_markdown_extension(path) && path.is_file() {
            match open_markdown_file(app, path) {
                Ok(true) => opened_file_window = true,
                Ok(false) => used_library = true,
                Err(e) => eprintln!("Failed to open {:?}: {}", path, e),
            }
        } else if path.is_dir() {
            let canonical = path.canonicalize().unwrap_or(path.clone());
            let state = app.state::<AppState>();
            // Full initialization: directory creation, write-access check,
            // asset-scope update, config/settings persist, and search-index rebuild
            match initialize_notes_folder(app, &canonical, &state) {
                Ok(_) => used_library = true,
                Err(e) => {
                    eprintln!("Failed to initialize notes folder {:?}: {}", canonical, e);
                }
            }
        }
    }

    used_library || !opened_file_window
}

// On macOS, WKWebView reads per-app preferences from NSUserDefaults to decide
// whether to show the spelling underline and apply auto-correct in contenteditable
// regions. These keys default to off for new bundle IDs, which is why a fresh
// Tauri app gets neither the red underline nor auto-replace even when the HTML
// `spellcheck`/`autocorrect` attributes are set. Seed missing WebKit preferences
// before the webview is constructed; existing user-toggled values still win.
#[cfg(target_os = "macos")]
fn enable_webview_spellcheck_defaults() {
    use objc2_foundation::{NSString, NSUserDefaults};

    let keys = [
        "WebContinuousSpellCheckingEnabled",
        "WebGrammarCheckingEnabled",
        "WebAutomaticSpellingCorrectionEnabled",
    ];

    let defaults = NSUserDefaults::standardUserDefaults();
    for key in keys {
        let key = NSString::from_str(key);
        if defaults.objectForKey(&key).is_none() {
            defaults.setBool_forKey(true, &key);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "macos")]
    enable_webview_spellcheck_defaults();

    let app = tauri::Builder::default()
        .manage(PendingOpenedFiles(Mutex::new(Some(Vec::new()))))
        .manage(Quitting::default())
        .manage(Restarting::default())
        // Single-instance: forward CLI args from subsequent launches to the running instance
        .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            if open_paths(app, &cli_paths(&args, &cwd)) {
                show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_asynchronous_uri_scheme_protocol(
            connections::ASSET_PROTOCOL,
            connections::handle_asset_request,
        )
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_menu(app_menu(app.handle())?)?;

            // Load app config on startup (contains notes folder path)
            let mut app_config = load_app_config(app.handle());

            // Normalize legacy/invalid saved paths (e.g. file:// URI from older builds)
            if let Some(saved_path) = app_config.notes_folder.clone() {
                match normalize_notes_folder_path(&saved_path) {
                    Ok(normalized) if normalized.is_dir() => {
                        let normalized_str = normalized.to_string_lossy().into_owned();
                        if normalized_str != saved_path {
                            app_config.notes_folder = Some(normalized_str);
                            let _ = save_app_config(app.handle(), &app_config);
                        }
                    }
                    Ok(normalized) => {
                        // Path is structurally valid but not currently a directory
                        // (e.g., unmounted drive). Preserve the user's preference.
                        eprintln!("Notes folder not found (may be temporarily unavailable): {:?}", normalized);
                    }
                    Err(_) => {
                        app_config.notes_folder = None;
                        let _ = save_app_config(app.handle(), &app_config);
                    }
                }
            }

            // Load global settings, merged with the folder settings if a notes folder is set
            let app_data_dir = app.path().app_data_dir()?;
            let settings = storage::load(&app_data_dir, app_config.notes_folder.as_deref());

            // Initialize search index if notes folder is set
            let ignored_dirs = get_effective_ignored_dirs(&settings);
            let search_index = if let Some(ref folder) = app_config.notes_folder {
                if let Ok(index_path) = get_search_index_path(app.handle()) {
                    SearchIndex::new(&index_path).ok().inspect(|idx| {
                        let _ = idx.rebuild_index(&PathBuf::from(folder), &ignored_dirs);
                    })
                } else {
                    None
                }
            } else {
                None
            };

            let state = AppState {
                app_config: RwLock::new(app_config),
                settings: RwLock::new(settings),
                app_data_dir,
                notes_cache: RwLock::new(HashMap::new()),
                file_watcher: Mutex::new(None),
                search_index: Mutex::new(search_index),
                debounce_map: Arc::new(Mutex::new(HashMap::new())),
            };
            app.manage(state);
            app.manage(ai::AiSessions::default());
            app.manage(ai::AiModels::default());
            ai::warm_up();

            // Add notes folder to asset protocol scope so images can be served
            if let Some(ref folder) = app.state::<AppState>().app_config.read().expect("app_config read lock").notes_folder.clone() {
                let _ = app.asset_protocol_scope().allow_directory(folder, true);
            }

            // Open launch files (CLI args, and on macOS the files of "Open With").
            // The main window starts hidden; show it only when no file window opened or
            // the library was used, so that opening a file shows only that file's window.
            let cwd = std::env::current_dir()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            let mut launch_paths = cli_paths(&std::env::args().collect::<Vec<_>>(), &cwd);
            launch_paths.extend(
                app.state::<PendingOpenedFiles>()
                    .0
                    .lock()
                    .expect("pending opened files mutex")
                    .take()
                    .unwrap_or_default(),
            );

            if open_paths(app.handle(), &launch_paths) {
                show_main_window(app.handle());
            } else if let Some(main_window) = app.get_webview_window("main") {
                // Linux creates the main window visible
                let _ = main_window.hide();
            }

            Ok(())
        })
        .on_menu_event(|app, event| handle_menu_event(app, event.id().as_ref()))
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                ai::close_window_sessions(window.app_handle(), window.label());
                let app = window.app_handle();
                if window.label().starts_with(UNTITLED_LABEL_PREFIX)
                    && app.state::<Quitting>().0.load(Ordering::SeqCst)
                {
                    close_next_untitled_or_exit(app, window.label());
                }
            }
            // Handle drag-and-drop of .md files onto any window
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                let app = window.app_handle();
                for path in paths {
                    if is_markdown_extension(path) && path.is_file() {
                        if let Err(e) = open_markdown_file(app, path) {
                            eprintln!("Failed to open {:?}: {}", path, e);
                        }
                    }
                }
            }

            // Windows/Linux have no dock to reopen a hidden main window: quit when the
            // last visible window closes.
            #[cfg(not(target_os = "macos"))]
            if let tauri::WindowEvent::Destroyed = event {
                let app = window.app_handle();
                let any_visible = app.webview_windows().iter().any(|(label, other)| {
                    label.as_str() != window.label() && other.is_visible().unwrap_or(false)
                });
                if !any_visible {
                    app.exit(0);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_notes_folder,
            set_notes_folder,
            list_notes,
            read_note,
            save_note,
            delete_note,
            create_note,
            list_folders,
            create_folder,
            delete_folder,
            rename_folder,
            move_note,
            move_folder,
            get_settings,
            update_settings,
            update_git_enabled,
            preview_note_name,
            write_file,
            search_notes,
            start_file_watcher,
            rebuild_search_index,
            get_default_ignored_patterns,
            copy_to_clipboard,
            copy_image_to_assets,
            save_clipboard_image,
            open_folder_dialog,
            open_in_file_manager,
            open_url_safe,
            git_is_available,
            git_get_status,
            git_init_repo,
            git_commit,
            git_push,
            git_fetch,
            git_pull,
            git_add_remote,
            git_set_remote_url,
            git_remove_remote,
            git_push_with_upstream,
            ai::ai_providers,
            ai::ai_list_models,
            ai::ai_prompt,
            ai::ai_abort,
            ai::ai_close,
            ai::chats::ai_chat_list,
            ai::chats::ai_chat_create,
            ai::chats::ai_chat_get,
            ai::chats::ai_chat_rename,
            ai::chats::ai_chat_set_archived,
            ai::chats::ai_chat_set_custom,
            ai::chats::ai_chat_delete,
            ai::chats::ai_chat_messages,
            ai::chats::ai_chat_append,
            ai::checkpoints::ai_checkpoint_create,
            ai::checkpoints::ai_checkpoint_restore,
            ai::checkpoints::ai_checkpoint_changes,
            ai::checkpoints::ai_checkpoint_diff,
            read_file_direct,
            save_file_direct,
            import_file_to_folder,
            open_file_preview,
            create_untitled_file,
            save_untitled_file,
            discard_untitled_file,
            cancel_quit,
            restart_app,
            open_settings_window,
            show_settings_window,
            get_recent_files,
            close_notes_folder,
            install_cli,
            uninstall_cli,
            get_cli_status,
            set_title_bar_theme,
            connections::connections_list,
            connections::connections_add,
            connections::connections_rename,
            connections::connections_remove,
            connections::connection_request,
            connections::connection_upload,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    // Use .run() callback to handle macOS "Open With" file events and dock clicks.
    // RunEvent::Opened and RunEvent::Reopen are macOS-only in Tauri v2.
    app.run(|_app_handle, _event| {
        if let tauri::RunEvent::Exit = _event {
            ai::close_all(_app_handle);
        }
        #[cfg(target_os = "macos")]
        match _event {
            tauri::RunEvent::Opened { urls } => {
                let paths: Vec<PathBuf> =
                    urls.iter().filter_map(|url| url.to_file_path().ok()).collect();
                let pending = _app_handle.state::<PendingOpenedFiles>();
                let mut pending = pending.0.lock().expect("pending opened files mutex");
                if let Some(queue) = pending.as_mut() {
                    // Cold start: setup has not run yet and opens these files.
                    queue.extend(paths);
                } else {
                    drop(pending);
                    if open_paths(_app_handle, &paths) {
                        show_main_window(_app_handle);
                    }
                }
            }
            // Dock click with no visible window (e.g. the last file window closed while
            // the main window is hidden): show the start screen or the library.
            tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } => show_main_window(_app_handle),
            _ => {}
        }
    });
}

#[cfg(test)]
mod settings_window_tests {
    use super::*;
    use tauri::Listener;

    #[test]
    fn saved_settings_emit_change_notification() {
        let app = tauri::test::mock_app();
        let root = std::env::temp_dir().join(format!("itch-settings-event-{}", std::process::id()));
        app.manage(AppState {
            app_data_dir: root.clone(),
            ..Default::default()
        });
        let (sender, receiver) = std::sync::mpsc::channel();
        app.listen("settings-changed", move |event| {
            sender.send(event.payload().to_string()).unwrap();
        });

        update_settings(
            app.handle().clone(),
            Settings {
                theme: ThemeSettings {
                    mode: "dark".to_string(),
                    ..Default::default()
                },
                interface_zoom: Some(1.2),
                ..Default::default()
            },
            app.state(),
        )
        .unwrap();

        let payload = receiver.recv_timeout(Duration::from_secs(1)).unwrap();
        let settings: serde_json::Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(settings["theme"]["mode"], "dark");
        assert_eq!(settings["interfaceZoom"], 1.2);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn settings_opens_in_one_separate_window() {
        let app = tauri::test::mock_app();
        WebviewWindowBuilder::new(&app, "main", WebviewUrl::default())
            .build()
            .unwrap();
        tauri::async_runtime::block_on(open_settings_window(app.handle().clone())).unwrap();

        let window = app.get_webview_window("settings").expect("settings window");
        assert_eq!(window.url().unwrap().query(), Some("mode=settings"));

        tauri::async_runtime::block_on(open_settings_window(app.handle().clone())).unwrap();
        assert!(app.get_webview_window("main").is_some());
        assert_eq!(app.webview_windows().len(), 2);
    }
}

#[cfg(test)]
mod file_window_tests {
    use super::*;

    #[test]
    fn file_window_can_show_images_next_to_the_file() {
        let app = tauri::test::mock_app();
        let root = std::env::temp_dir().join(format!("itch-file-images-{}", std::process::id()));
        let folder = root.join(".hidden").join("brief");
        std::fs::create_dir_all(folder.join("img")).unwrap();
        std::fs::write(folder.join("README.md"), "![](a.png)").unwrap();
        std::fs::write(folder.join("a.png"), "").unwrap();
        std::fs::write(folder.join("img").join("b.png"), "").unwrap();
        let scope = app.asset_protocol_scope();
        assert!(!scope.is_allowed(folder.join("a.png")));

        let file = folder.join("README.md").canonicalize().unwrap();
        create_preview_window(app.handle(), &file.to_string_lossy()).unwrap();

        assert!(scope.is_allowed(folder.join("a.png")));
        assert!(scope.is_allowed(folder.join("img").join("b.png")));
        std::fs::remove_dir_all(root).unwrap();
    }
}

#[cfg(target_os = "windows")]
mod windows_title_bar {
    use tauri::WebviewWindow;

    #[allow(non_snake_case)]
    mod dwm {
        pub const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
        pub const DWMWA_CAPTION_COLOR: u32 = 35;
        pub const DWMWA_BORDER_COLOR: u32 = 34;

        extern "system" {
            pub fn DwmSetWindowAttribute(
                hwnd: isize,
                attr: u32,
                value: *const std::ffi::c_void,
                size: u32,
            ) -> i32;
        }
    }

    pub fn apply_title_bar_theme(window: &WebviewWindow, is_dark: bool, rgb: (u8, u8, u8)) {
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        let hwnd = hwnd.0 as isize;

        // Windows COLORREF is little-endian 0x00BBGGRR
        let (r, g, b) = rgb;
        let caption_color: u32 =
            ((b as u32) << 16) | ((g as u32) << 8) | (r as u32);

        unsafe {
            let set_attr = |attr: u32, value: *const std::ffi::c_void, size: u32| {
                let _ = dwm::DwmSetWindowAttribute(hwnd, attr, value, size);
            };

            let dark_mode: i32 = if is_dark { 1 } else { 0 };
            set_attr(
                dwm::DWMWA_USE_IMMERSIVE_DARK_MODE,
                &dark_mode as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<i32>() as u32,
            );
            set_attr(
                dwm::DWMWA_CAPTION_COLOR,
                &caption_color as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            );
            set_attr(
                dwm::DWMWA_BORDER_COLOR,
                &caption_color as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

#[tauri::command]
fn set_title_bar_theme(
    app: AppHandle,
    is_dark: bool,
    r: u8,
    g: u8,
    b: u8,
) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        for (label, window) in app.webview_windows() {
            if label == "main" || label == "settings" || label.starts_with("preview-") {
                windows_title_bar::apply_title_bar_theme(&window, is_dark, (r, g, b));
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, is_dark, r, g, b);
    }
    Ok(())
}

#[cfg(test)]
mod new_file_tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("itch-new-file-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(path: &Path) -> Result<PathBuf, String> {
        tauri::async_runtime::block_on(write_markdown_file(path, "# Ideas\n\nText"))
    }

    #[test]
    fn untitled_files_get_free_names() {
        let dir = temp_dir("untitled").join("untitled");

        let first = create_untitled_in(&dir).unwrap();
        let second = create_untitled_in(&dir).unwrap();

        assert_eq!(first, dir.join("Untitled.md"));
        assert_eq!(second, dir.join("Untitled 2.md"));
        assert_eq!(std::fs::read_to_string(&first).unwrap(), "");
    }

    #[test]
    fn only_files_in_the_untitled_folder_are_untitled() {
        let dir = temp_dir("inside");
        let untitled = dir.join("untitled");
        let file = create_untitled_in(&untitled).unwrap();
        std::fs::write(dir.join("Other.md"), "").unwrap();

        assert!(file_in_dir(&untitled, &file.to_string_lossy()).is_ok());
        assert!(file_in_dir(&untitled, &dir.join("Other.md").to_string_lossy()).is_err());
        let escape = untitled.join("..").join("Other.md");
        assert!(file_in_dir(&untitled, &escape.to_string_lossy()).is_err());
    }

    #[test]
    fn writes_markdown_file_at_path() {
        let dir = temp_dir("create");
        let path = dir.join("Ideas.md");

        assert_eq!(write(&path).unwrap(), path);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "# Ideas\n\nText");
    }

    #[test]
    fn adds_md_extension_when_missing() {
        let dir = temp_dir("extension");

        let created = write(&dir.join("Ideas")).unwrap();

        assert_eq!(created, dir.join("Ideas.md"));
        assert!(created.is_file());
    }

    #[test]
    fn keeps_existing_file_when_extension_is_added() {
        let dir = temp_dir("keep");
        std::fs::write(dir.join("Ideas.md"), "old text").unwrap();

        assert!(write(&dir.join("Ideas")).is_err());
        assert_eq!(std::fs::read_to_string(dir.join("Ideas.md")).unwrap(), "old text");
    }

    #[test]
    fn replaces_file_that_save_dialog_confirmed() {
        let dir = temp_dir("replace");
        let path = dir.join("Ideas.md");
        std::fs::write(&path, "old text").unwrap();

        write(&path).unwrap();

        assert_eq!(std::fs::read_to_string(&path).unwrap(), "# Ideas\n\nText");
    }
}
