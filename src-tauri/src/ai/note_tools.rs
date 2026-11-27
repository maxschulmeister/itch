//! The note tools of the Ollama chat. The CLIs have their own file tools;
//! Ollama only calls the model, so Itch runs these tools itself. They work
//! only on markdown files inside the notes folder.

use super::{ToolAccess, Workspace};
use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};

/// The longest note text that `read_note` returns.
const READ_MAX_CHARS: usize = 50_000;
const LIST_MAX: usize = 500;
const SEARCH_MAX: usize = 50;

/// The tool definitions for `/api/chat`, for the access of the workspace.
pub fn definitions(access: ToolAccess) -> Value {
    let tool = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({
            "type": "function",
            "function": {
                "name": name,
                "description": description,
                "parameters": { "type": "object", "properties": properties, "required": required },
            },
        })
    };
    let path = json!({ "type": "string", "description": "The note path in the notes folder, for example `Ideas/Plan.md`." });
    let mut tools = vec![
        tool(
            "list_notes",
            "Lists the paths of all notes.",
            json!({}),
            &[],
        ),
        tool(
            "read_note",
            "Reads the markdown of a note.",
            json!({ "path": path }),
            &["path"],
        ),
        tool(
            "search_notes",
            "Finds the lines of all notes that contain a text (case does not matter).",
            json!({ "query": { "type": "string" } }),
            &["query"],
        ),
    ];
    if access == ToolAccess::Write {
        tools.push(tool(
            "write_note",
            "Creates a note, or replaces all text of a note.",
            json!({ "path": path, "content": { "type": "string" } }),
            &["path", "content"],
        ));
        tools.push(tool(
            "edit_note",
            "Replaces one exact text in a note. The old text must occur exactly once.",
            json!({ "path": path, "old_text": { "type": "string" }, "new_text": { "type": "string" } }),
            &["path", "old_text", "new_text"],
        ));
    }
    Value::Array(tools)
}

/// Runs tool `name` with `args`. Returns the output for the model, or an
/// error text (the model sees it too).
pub fn run(workspace: &Workspace, name: &str, args: &Value) -> Result<String, String> {
    let text = |key: &str| {
        args[key]
            .as_str()
            .ok_or_else(|| format!("The argument `{key}` is missing."))
    };
    let writes = matches!(name, "write_note" | "edit_note");
    if writes && workspace.access != ToolAccess::Write {
        return Err("This chat cannot change notes.".to_string());
    }
    match name {
        "list_notes" => Ok(list(&workspace.folder).join("\n")),
        "read_note" => {
            let content = read(&note_path(workspace, text("path")?)?)?;
            Ok(content.chars().take(READ_MAX_CHARS).collect())
        }
        "search_notes" => Ok(search(&workspace.folder, text("query")?).join("\n")),
        "write_note" => {
            let path = note_path(workspace, text("path")?)?;
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("Could not create the folder: {e}"))?;
            }
            std::fs::write(&path, text("content")?)
                .map_err(|e| format!("Could not write the note: {e}"))?;
            Ok("The note is saved.".to_string())
        }
        "edit_note" => {
            let path = note_path(workspace, text("path")?)?;
            let content = read(&path)?;
            let old = text("old_text")?;
            match content.matches(old).count() {
                1 => {}
                0 => return Err("The old text is not in the note.".to_string()),
                n => return Err(format!("The old text occurs {n} times. Give more text.")),
            }
            std::fs::write(&path, content.replacen(old, text("new_text")?, 1))
                .map_err(|e| format!("Could not write the note: {e}"))?;
            Ok("The note is changed.".to_string())
        }
        _ => Err(format!("Unknown tool: {name}")),
    }
}

fn read(path: &Path) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|e| format!("Could not read the note: {e}"))
}

/// The file of note `path`: a relative `.md` path without `..` and hidden
/// folders (checkpoints leave them out), in the notes folder also after
/// symbolic links.
fn note_path(workspace: &Workspace, path: &str) -> Result<PathBuf, String> {
    let relative = Path::new(path);
    let plain = relative
        .components()
        .all(|c| matches!(c, Component::Normal(name) if !name.to_string_lossy().starts_with('.')));
    if path.is_empty() || !plain || relative.extension().and_then(|e| e.to_str()) != Some("md") {
        return Err(format!(
            "Invalid note path: {path:?}. Use a relative path that ends with `.md`."
        ));
    }
    let full = workspace.folder.join(relative);
    // The deepest path that exists must be in the notes folder. A broken
    // link exists too: it does not resolve, so it fails.
    let root = workspace
        .folder
        .canonicalize()
        .map_err(|e| format!("The notes folder is not available: {e}"))?;
    let existing = full
        .ancestors()
        .find(|p| p.symlink_metadata().is_ok())
        .unwrap_or(&workspace.folder);
    let real = existing
        .canonicalize()
        .map_err(|e| format!("Invalid note path: {e}"))?;
    if real.starts_with(&root) {
        Ok(full)
    } else {
        Err(format!(
            "Invalid note path: {path:?} is outside the notes folder."
        ))
    }
}

/// The notes in `folder`, without hidden files and folders (as `note_path`
/// and the checkpoints) and `node_modules`.
fn notes(folder: &Path) -> impl Iterator<Item = (String, PathBuf)> + '_ {
    walkdir::WalkDir::new(folder)
        .min_depth(1)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !(name.starts_with('.') || (e.file_type().is_dir() && name == "node_modules"))
        })
        .flatten()
        .filter(|e| {
            e.file_type().is_file() && e.path().extension().and_then(|x| x.to_str()) == Some("md")
        })
        .filter_map(move |e| {
            let relative = e.path().strip_prefix(folder).ok()?;
            let parts: Vec<_> = relative.iter().map(|c| c.to_string_lossy()).collect();
            Some((parts.join("/"), e.path().to_path_buf()))
        })
}

fn list(folder: &Path) -> Vec<String> {
    let mut paths: Vec<String> = notes(folder).map(|(path, _)| path).collect();
    paths.sort();
    paths.truncate(LIST_MAX);
    paths
}

fn search(folder: &Path, query: &str) -> Vec<String> {
    let needle = query.to_lowercase();
    let mut hits = Vec::new();
    for (path, file) in notes(folder) {
        let content = std::fs::read_to_string(file).unwrap_or_default();
        // Lowercase text has the same lines.
        let lower = content.to_lowercase();
        for (i, (line, lower)) in content.lines().zip(lower.lines()).enumerate() {
            if lower.contains(&needle) {
                hits.push(format!("{path}:{}: {}", i + 1, line.trim()));
                if hits.len() == SEARCH_MAX {
                    return hits;
                }
            }
        }
    }
    hits
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::test_support::TempFile;
    use std::fs;

    fn workspace(name: &str, access: ToolAccess) -> (TempFile, Workspace) {
        let temp = TempFile::new(&format!("note-tools-{name}"));
        let folder = temp.path.join("notes");
        fs::create_dir_all(folder.join("Ideas")).unwrap();
        fs::create_dir_all(folder.join(".git")).unwrap();
        fs::write(folder.join("Plan.md"), "# Plan\n\nShip the panel.\n").unwrap();
        fs::write(folder.join("Ideas/More.md"), "More tests\nship it\n").unwrap();
        fs::write(folder.join(".git/x.md"), "hidden").unwrap();
        fs::write(folder.join(".secret.md"), "ship hidden").unwrap();
        fs::write(folder.join("image.png"), "png").unwrap();
        (temp, Workspace { folder, access })
    }

    #[test]
    fn lists_reads_and_searches_notes() {
        let (_t, w) = workspace("read", ToolAccess::Read);
        assert_eq!(
            run(&w, "list_notes", &json!({})),
            Ok("Ideas/More.md\nPlan.md".to_string())
        );
        assert_eq!(
            run(&w, "read_note", &json!({ "path": "Plan.md" })),
            Ok("# Plan\n\nShip the panel.\n".to_string())
        );
        let hits = run(&w, "search_notes", &json!({ "query": "SHIP" })).unwrap();
        let mut hits: Vec<&str> = hits.lines().collect();
        hits.sort();
        assert_eq!(
            hits,
            ["Ideas/More.md:2: ship it", "Plan.md:3: Ship the panel."]
        );
    }

    #[test]
    fn read_access_cannot_change_notes() {
        let (_t, w) = workspace("read-only", ToolAccess::Read);
        assert!(run(
            &w,
            "write_note",
            &json!({ "path": "New.md", "content": "x" })
        )
        .is_err());
        assert!(!w.folder.join("New.md").exists());
        let names: Vec<_> = definitions(ToolAccess::Read)
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["function"]["name"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(names, ["list_notes", "read_note", "search_notes"]);
    }

    #[test]
    fn write_access_writes_and_edits_notes() {
        let (_t, w) = workspace("write", ToolAccess::Write);
        run(
            &w,
            "write_note",
            &json!({ "path": "New/Note.md", "content": "Hello" }),
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(w.folder.join("New/Note.md")).unwrap(),
            "Hello"
        );
        run(
            &w,
            "edit_note",
            &json!({ "path": "Plan.md", "old_text": "Ship", "new_text": "Test" }),
        )
        .unwrap();
        assert_eq!(
            fs::read_to_string(w.folder.join("Plan.md")).unwrap(),
            "# Plan\n\nTest the panel.\n"
        );
        assert!(run(
            &w,
            "edit_note",
            &json!({ "path": "Plan.md", "old_text": "nope", "new_text": "x" })
        )
        .is_err());
        fs::write(w.folder.join("Twice.md"), "a a").unwrap();
        assert!(run(
            &w,
            "edit_note",
            &json!({ "path": "Twice.md", "old_text": "a", "new_text": "b" })
        )
        .is_err());
    }

    #[test]
    fn paths_stay_markdown_files_in_the_notes_folder() {
        let (temp, w) = workspace("paths", ToolAccess::Write);
        fs::write(temp.path.join("outside.md"), "secret").unwrap();
        for path in [
            "../outside.md",
            "/etc/hosts",
            "Plan.txt",
            "",
            "Ideas/../../outside.md",
        ] {
            assert!(
                run(&w, "read_note", &json!({ "path": path })).is_err(),
                "{path:?}"
            );
            assert!(
                run(&w, "write_note", &json!({ "path": path, "content": "x" })).is_err(),
                "{path:?}"
            );
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&temp.path, w.folder.join("link")).unwrap();
            assert!(run(&w, "read_note", &json!({ "path": "link/outside.md" })).is_err());
        }
        assert_eq!(
            fs::read_to_string(temp.path.join("outside.md")).unwrap(),
            "secret"
        );
    }

    #[test]
    fn hidden_folders_are_not_notes() {
        let (_t, w) = workspace("hidden", ToolAccess::Write);
        for path in [".git/x.md", ".obsidian/new.md", "Ideas/.trash/x.md"] {
            assert!(
                run(&w, "read_note", &json!({ "path": path })).is_err(),
                "{path}"
            );
            assert!(
                run(&w, "write_note", &json!({ "path": path, "content": "x" })).is_err(),
                "{path}"
            );
        }
        assert!(!w.folder.join(".obsidian").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_broken_link_cannot_write_outside_the_folder() {
        let (temp, w) = workspace("broken-link", ToolAccess::Write);
        let target = temp.path.join("new-outside.md");
        std::os::unix::fs::symlink(&target, w.folder.join("Escape.md")).unwrap();
        std::os::unix::fs::symlink(temp.path.join("missing"), w.folder.join("Gone")).unwrap();
        for path in ["Escape.md", "Gone/x.md"] {
            assert!(
                run(&w, "write_note", &json!({ "path": path, "content": "x" })).is_err(),
                "{path}"
            );
        }
        assert!(!target.exists());
        assert!(!temp.path.join("missing").exists());
    }

    #[test]
    fn the_list_has_the_first_notes_by_path() {
        let (_t, w) = workspace("many", ToolAccess::Read);
        for i in 0..LIST_MAX {
            fs::write(w.folder.join(format!("z{i:04}.md")), "").unwrap();
        }
        let list = run(&w, "list_notes", &json!({})).unwrap();
        let paths: Vec<&str> = list.lines().collect();
        assert_eq!(paths.len(), LIST_MAX);
        assert_eq!(&paths[..2], ["Ideas/More.md", "Plan.md"]);
    }
}
