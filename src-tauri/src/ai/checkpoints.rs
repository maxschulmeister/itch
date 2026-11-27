//! Checkpoints of the notes folder for the AI chat. A shadow git repository
//! in `{app_data}/checkpoints/{folder-key}` has the notes folder as its work
//! tree: the notes folder gets no `.git`, and the user's own git repository
//! (if there is one) does not change. A checkpoint before each agent turn
//! lets the user restore the files of that turn.

use crate::git::git_cmd;
use crate::{get_effective_ignored_dirs, AppState};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use tauri::State;

/// One changed file between a checkpoint and now.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    /// The path in the notes folder, with `/` separators.
    pub path: String,
    pub status: ChangeStatus,
    /// Added and removed lines. Zero for binary files.
    pub added: u32,
    pub removed: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeStatus {
    Added,
    Modified,
    Deleted,
}

/// Folders of other apps that are never part of a checkpoint. Git always
/// skips `.git` folders. Unlike `EXCLUDED_DIRS` of the note list, `assets`
/// is in checkpoints: an agent can change the images of notes.
const EXCLUDED: &[&str] = &[".scratch", ".obsidian", ".trash"];

/// Turns off the attributes of the notes folder (line endings, filters,
/// keyword expansion), so that a restore writes the saved bytes.
const ATTRIBUTES: &str = "* -text -eol -ident -filter -working-tree-encoding\n";

/// The largest diff that the panel shows.
const DIFF_MAX_BYTES: usize = 100_000;

/// One git command at a time: git locks the index of the shadow repository.
static GIT_LOCK: Mutex<()> = Mutex::new(());

#[cfg(windows)]
const NULL_DEVICE: &str = "NUL";
#[cfg(not(windows))]
const NULL_DEVICE: &str = "/dev/null";

/// A checkpoint id is a full commit hash, never a ref or an option.
fn check_id(id: &str) -> Result<(), String> {
    let valid = matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit());
    if valid {
        Ok(())
    } else {
        Err(format!("Invalid checkpoint: {id:?}"))
    }
}

/// A path in the notes folder: relative and without `..`.
fn check_path(path: &str) -> Result<(), String> {
    let inside = !path.is_empty()
        && Path::new(path)
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)));
    if inside {
        Ok(())
    } else {
        Err(format!("Invalid path: {path:?}"))
    }
}

/// `name` for a glob pathspec, with the glob characters escaped.
fn glob_escape(name: &str) -> String {
    name.chars()
        .flat_map(|c| match c {
            '\\' | '*' | '?' | '[' | ']' => vec!['\\', c],
            _ => vec![c],
        })
        .collect()
}

/// The shadow repository of one notes folder.
pub struct Shadow {
    git_dir: PathBuf,
    work_tree: PathBuf,
}

impl Shadow {
    pub fn new(git_dir: &Path, work_tree: &Path) -> Self {
        Self {
            git_dir: git_dir.to_path_buf(),
            work_tree: work_tree.to_path_buf(),
        }
    }

    /// Runs git on the shadow repository. The user's git configuration and
    /// git environment do not apply, so that hooks, signing, global ignores
    /// or another repository do not change a checkpoint.
    fn git(&self, args: &[&str]) -> Result<String, String> {
        let mut command = git_cmd();
        for (key, _) in std::env::vars_os() {
            if key.to_string_lossy().starts_with("GIT_") {
                command.env_remove(key);
            }
        }
        let output = command
            .args(["-c", "core.autocrlf=false", "-c", "core.quotepath=false"])
            .args(["-c", "core.longpaths=true"])
            .args(args)
            .env("GIT_DIR", &self.git_dir)
            .env("GIT_WORK_TREE", &self.work_tree)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", NULL_DEVICE)
            .env("GIT_AUTHOR_NAME", "Itch")
            .env("GIT_AUTHOR_EMAIL", "itch@localhost")
            .env("GIT_COMMITTER_NAME", "Itch")
            .env("GIT_COMMITTER_EMAIL", "itch@localhost")
            .current_dir(&self.work_tree)
            .output()
            .map_err(|e| format!("Could not run git: {e}"))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(format!(
                "Checkpoint failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ))
        }
    }

    /// Creates the shadow repository on first use. Call with the lock.
    fn prepare(&self) -> Result<(), String> {
        // No other git runs on the shadow repository (`GIT_LOCK`, one app
        // instance): a lock file is left from a git that was killed.
        for stale in ["index.lock", "HEAD.lock"] {
            let _ = std::fs::remove_file(self.git_dir.join(stale));
        }
        if !self.git_dir.join("HEAD").exists() {
            std::fs::create_dir_all(&self.git_dir)
                .map_err(|e| format!("Could not create the checkpoints: {e}"))?;
            self.git(&["init", "-q"])?;
        }
        let info = self.git_dir.join("info");
        std::fs::create_dir_all(&info)
            .and_then(|_| std::fs::write(info.join("attributes"), ATTRIBUTES))
            .map_err(|e| format!("Could not write the checkpoint settings: {e}"))
    }

    /// Pathspecs that leave out the excluded and ignored folders at any
    /// depth, and nested git repositories (git cannot save their files).
    fn excludes(&self, ignored: &[String]) -> Vec<String> {
        let skip: Vec<&str> = EXCLUDED
            .iter()
            .copied()
            .chain(ignored.iter().map(String::as_str))
            .filter(|name| !name.is_empty() && !name.contains(['/', '\\']))
            .collect();
        let mut specs: Vec<String> = skip
            .iter()
            .map(|name| format!(":(exclude,glob)**/{}/**", glob_escape(name)))
            .collect();
        let mut entries = walkdir::WalkDir::new(&self.work_tree)
            .min_depth(1)
            .into_iter();
        while let Some(entry) = entries.next() {
            let Ok(entry) = entry else { continue };
            let name = entry.file_name().to_string_lossy();
            if name == ".git" {
                let repo = entry
                    .path()
                    .parent()
                    .and_then(|p| p.strip_prefix(&self.work_tree).ok());
                if let Some(repo) = repo.filter(|r| !r.as_os_str().is_empty()) {
                    let repo: Vec<_> = repo.iter().map(|c| c.to_string_lossy()).collect();
                    specs.push(format!(":(exclude,literal){}", repo.join("/")));
                }
                if entry.file_type().is_dir() {
                    entries.skip_current_dir();
                }
            } else if entry.file_type().is_dir() && skip.contains(&name.as_ref()) {
                entries.skip_current_dir();
            }
        }
        specs
    }

    /// Puts the current files in the index of the shadow repository, also
    /// the files that the user's `.gitignore` leaves out. Returns the
    /// pathspecs of the checkpoint files for the next git command: a folder
    /// that became excluded later (for example a new nested repository) can
    /// still be in older checkpoints. Call with the lock.
    fn stage(&self, ignored: &[String]) -> Result<Vec<String>, String> {
        self.prepare()?;
        let mut pathspecs = vec![".".to_string()];
        pathspecs.extend(self.excludes(ignored));
        let mut args = vec!["add", "-A", "-f", "--"];
        args.extend(pathspecs.iter().map(String::as_str));
        self.git(&args)?;
        Ok(pathspecs)
    }

    /// Saves the notes folder as a commit, unless it did not change since the
    /// last checkpoint. Call with the lock.
    fn commit(&self, ignored: &[String]) -> Result<String, String> {
        self.stage(ignored)?;
        let tree = self.git(&["write-tree"])?.trim().to_string();
        let head = self
            .git(&["rev-parse", "-q", "--verify", "HEAD"])
            .ok()
            .map(|head| head.trim().to_string());
        if let Some(head) = &head {
            if self
                .git(&["rev-parse", &format!("{head}^{{tree}}")])?
                .trim()
                == tree
            {
                return Ok(head.clone());
            }
        }
        let mut args = vec![
            "commit-tree",
            "--no-gpg-sign",
            tree.as_str(),
            "-m",
            "Checkpoint",
        ];
        if let Some(head) = &head {
            args.extend(["-p", head.as_str()]);
        }
        let commit = self.git(&args)?.trim().to_string();
        self.git(&["update-ref", "HEAD", &commit])?;
        Ok(commit)
    }

    /// Saves the state of the notes folder. Returns the checkpoint id, the
    /// same id as the last checkpoint when nothing changed.
    pub fn checkpoint(&self, ignored: &[String]) -> Result<String, String> {
        let _lock = lock();
        self.commit(ignored)
    }

    /// Restores the files of checkpoint `id`: changed and deleted files come
    /// back, and files that were added later are removed. Save a checkpoint
    /// first, to undo the restore.
    pub fn restore(&self, id: &str, ignored: &[String]) -> Result<(), String> {
        check_id(id)?;
        let _lock = lock();
        self.git(&["cat-file", "-e", &format!("{id}^{{commit}}")])
            .map_err(|_| format!("Unknown checkpoint: {id}"))?;
        // The index then has the current files, so that `restore` removes
        // the files that the checkpoint does not have.
        let pathspecs = self.stage(ignored)?;
        let source = format!("--source={id}");
        let mut args = vec!["restore", &source, "--staged", "--worktree", "--"];
        args.extend(pathspecs.iter().map(String::as_str));
        self.git(&args).map(|_| ())
    }

    /// The files that changed since checkpoint `id`.
    pub fn changes(&self, id: &str, ignored: &[String]) -> Result<Vec<FileChange>, String> {
        check_id(id)?;
        let _lock = lock();
        let pathspecs = self.stage(ignored)?;
        let diff = |format: &'static str| {
            let mut args = vec!["diff", "--cached", format, "-z", "--no-renames", id, "--"];
            args.extend(pathspecs.iter().map(String::as_str));
            self.git(&args)
        };
        let statuses = diff("--name-status")?;
        let counts = diff("--numstat")?;
        let mut lines = std::collections::HashMap::new();
        for entry in counts.split('\0').filter(|e| !e.is_empty()) {
            let mut fields = entry.splitn(3, '\t');
            if let (Some(added), Some(removed), Some(path)) =
                (fields.next(), fields.next(), fields.next())
            {
                lines.insert(
                    path,
                    (added.parse().unwrap_or(0), removed.parse().unwrap_or(0)),
                );
            }
        }
        let fields: Vec<&str> = statuses.split('\0').collect();
        Ok(fields
            .chunks(2)
            .filter_map(|pair| {
                let status = match pair.first()?.chars().next()? {
                    'A' => ChangeStatus::Added,
                    'D' => ChangeStatus::Deleted,
                    _ => ChangeStatus::Modified,
                };
                let path = *pair.get(1)?;
                let (added, removed) = lines.get(path).copied().unwrap_or((0, 0));
                Some(FileChange {
                    path: path.to_string(),
                    status,
                    added,
                    removed,
                })
            })
            .collect())
    }

    /// The unified diff of `path` since checkpoint `id`, shortened to
    /// `DIFF_MAX_BYTES`. It compares with the file on disk: `changes` has put
    /// new files in the index already.
    pub fn diff(&self, id: &str, path: &str) -> Result<String, String> {
        check_id(id)?;
        check_path(path)?;
        let _lock = lock();
        let pathspec = format!(":(literal){path}");
        let args = [
            "diff",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            id,
            "--",
            &pathspec,
        ];
        let mut diff = self.git(&args)?;
        if diff.len() > DIFF_MAX_BYTES {
            let end = (0..=DIFF_MAX_BYTES)
                .rev()
                .find(|&i| diff.is_char_boundary(i))
                .unwrap_or(0);
            diff.truncate(end);
            diff.push_str("\n[The diff is too long to show.]\n");
        }
        Ok(diff)
    }
}

fn lock() -> MutexGuard<'static, ()> {
    GIT_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// Runs `f` on the shadow repository of the open notes folder, with its
/// ignored folders, in a blocking thread.
async fn with_shadow<T: Send + 'static>(
    app_state: State<'_, AppState>,
    f: impl FnOnce(&Shadow, &[String]) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let ignored =
        get_effective_ignored_dirs(&app_state.settings.read().expect("settings read lock"));
    super::with_folder_data(&app_state, "checkpoints", move |git_dir, notes| {
        f(&Shadow::new(git_dir, notes), &ignored)
    })
    .await
}

/// Saves a checkpoint of the notes folder. `None` when git is not installed:
/// then the chat has no checkpoints.
#[tauri::command]
pub async fn ai_checkpoint_create(
    app_state: State<'_, AppState>,
) -> Result<Option<String>, String> {
    with_shadow(app_state, |shadow, ignored| {
        // Asked once: the result does not change while the app runs.
        static GIT_AVAILABLE: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        if !*GIT_AVAILABLE.get_or_init(crate::git::is_available) {
            return Ok(None);
        }
        shadow.checkpoint(ignored).map(Some)
    })
    .await
}

/// Restores checkpoint `id`. Save a checkpoint first, to undo it.
#[tauri::command]
pub async fn ai_checkpoint_restore(
    app_state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    with_shadow(app_state, move |shadow, ignored| {
        shadow.restore(&id, ignored)
    })
    .await
}

#[tauri::command]
pub async fn ai_checkpoint_changes(
    app_state: State<'_, AppState>,
    id: String,
) -> Result<Vec<FileChange>, String> {
    with_shadow(app_state, move |shadow, ignored| {
        shadow.changes(&id, ignored)
    })
    .await
}

#[tauri::command]
pub async fn ai_checkpoint_diff(
    app_state: State<'_, AppState>,
    id: String,
    path: String,
) -> Result<String, String> {
    with_shadow(app_state, move |shadow, _| shadow.diff(&id, &path)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::test_support::TempFile;
    use std::fs;

    struct Folder {
        _temp: TempFile,
        notes: PathBuf,
        shadow: Shadow,
    }

    fn folder(name: &str) -> Folder {
        let temp = TempFile::new(&format!("checkpoints-{name}"));
        let notes = temp.path.join("notes");
        fs::create_dir_all(notes.join("sub")).unwrap();
        fs::write(notes.join("a.md"), "# A\n\nOne\n").unwrap();
        fs::write(notes.join("sub/b.md"), "# B\n").unwrap();
        let shadow = Shadow::new(&temp.path.join("shadow"), &notes);
        Folder {
            _temp: temp,
            notes,
            shadow,
        }
    }

    fn read(path: PathBuf) -> Option<String> {
        fs::read_to_string(path).ok()
    }

    fn user_git(dir: &Path, args: &[&str]) -> String {
        let out = crate::git::git_cmd()
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", NULL_DEVICE)
            .env("GIT_AUTHOR_NAME", "U")
            .env("GIT_AUTHOR_EMAIL", "u@x")
            .env("GIT_COMMITTER_NAME", "U")
            .env("GIT_COMMITTER_EMAIL", "u@x")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap()
    }

    #[test]
    fn restore_brings_back_changed_and_deleted_files_and_removes_new_ones() {
        let f = folder("restore");
        let id = f.shadow.checkpoint(&[]).unwrap();
        fs::write(f.notes.join("a.md"), "changed").unwrap();
        fs::remove_file(f.notes.join("sub/b.md")).unwrap();
        fs::write(f.notes.join("new.md"), "new").unwrap();

        f.shadow.restore(&id, &[]).unwrap();

        assert_eq!(read(f.notes.join("a.md")).as_deref(), Some("# A\n\nOne\n"));
        assert_eq!(read(f.notes.join("sub/b.md")).as_deref(), Some("# B\n"));
        assert_eq!(read(f.notes.join("new.md")), None);
    }

    #[test]
    fn an_unchanged_folder_keeps_its_checkpoint() {
        let f = folder("same");
        let first = f.shadow.checkpoint(&[]).unwrap();
        assert_eq!(f.shadow.checkpoint(&[]).unwrap(), first);
        fs::write(f.notes.join("a.md"), "changed").unwrap();
        assert_ne!(f.shadow.checkpoint(&[]).unwrap(), first);
    }

    #[test]
    fn the_notes_folder_gets_no_git_and_the_user_repository_does_not_change() {
        let f = folder("user-git");
        user_git(&f.notes, &["init", "-q"]);
        user_git(&f.notes, &["add", "a.md"]);
        user_git(&f.notes, &["commit", "-q", "-m", "user"]);
        let head = user_git(&f.notes, &["rev-parse", "HEAD"]);
        let status = user_git(&f.notes, &["status", "--porcelain"]);

        let id = f.shadow.checkpoint(&[]).unwrap();
        fs::write(f.notes.join("a.md"), "agent edit").unwrap();
        f.shadow.restore(&id, &[]).unwrap();

        assert_eq!(user_git(&f.notes, &["rev-parse", "HEAD"]), head);
        assert_eq!(user_git(&f.notes, &["status", "--porcelain"]), status);
        let plain = folder("no-git");
        plain.shadow.checkpoint(&[]).unwrap();
        assert!(!plain.notes.join(".git").exists());
    }

    #[test]
    fn ignored_folders_are_not_saved_or_restored() {
        let f = folder("ignored");
        fs::create_dir_all(f.notes.join("node_modules")).unwrap();
        fs::create_dir_all(f.notes.join(".obsidian")).unwrap();
        let ignored = vec!["node_modules".to_string()];
        let id = f.shadow.checkpoint(&ignored).unwrap();
        fs::write(f.notes.join("node_modules/x.js"), "x").unwrap();
        fs::write(f.notes.join(".obsidian/app.json"), "{}").unwrap();

        f.shadow.restore(&id, &ignored).unwrap();

        assert!(f.notes.join("node_modules/x.js").exists());
        assert!(f.notes.join(".obsidian/app.json").exists());
        assert_eq!(f.shadow.changes(&id, &ignored).unwrap(), vec![]);
    }

    #[test]
    fn changes_list_the_files_and_lines_since_a_checkpoint() {
        let f = folder("changes");
        let id = f.shadow.checkpoint(&[]).unwrap();
        fs::write(f.notes.join("a.md"), "# A\n\nTwo\n").unwrap();
        fs::remove_file(f.notes.join("sub/b.md")).unwrap();
        fs::write(f.notes.join("n e w.md"), "1\n2\n").unwrap();

        let mut changes = f.shadow.changes(&id, &[]).unwrap();
        changes.sort_by(|a, b| a.path.cmp(&b.path));
        let change = |path: &str, status, added, removed| FileChange {
            path: path.to_string(),
            status,
            added,
            removed,
        };
        assert_eq!(
            changes,
            vec![
                change("a.md", ChangeStatus::Modified, 1, 1),
                change("n e w.md", ChangeStatus::Added, 2, 0),
                change("sub/b.md", ChangeStatus::Deleted, 0, 1),
            ]
        );
        let diff = f.shadow.diff(&id, "a.md").unwrap();
        assert!(diff.contains("-One\n+Two"), "{diff}");
    }

    #[test]
    fn checkpoint_ids_and_paths_are_checked() {
        let f = folder("ids");
        f.shadow.checkpoint(&[]).unwrap();
        for id in ["", "HEAD", "--all", "abc", &"0".repeat(40)] {
            assert!(f.shadow.restore(id, &[]).is_err(), "{id:?}");
        }
        let id = f.shadow.checkpoint(&[]).unwrap();
        assert!(f.shadow.diff(&id, "../outside.md").is_err());
        assert!(f.shadow.diff(&id, "/etc/hosts").is_err());
    }

    #[test]
    fn paths_with_option_or_pathspec_characters_are_plain_paths() {
        let f = folder("odd-paths");
        fs::write(f.notes.join("-todo.md"), "a\n").unwrap();
        fs::write(f.notes.join(":colon.md"), "a\n").unwrap();
        let id = f.shadow.checkpoint(&[]).unwrap();
        fs::write(f.notes.join("-todo.md"), "b\n").unwrap();
        fs::write(f.notes.join(":colon.md"), "b\n").unwrap();
        assert!(f.shadow.diff(&id, "-todo.md").unwrap().contains("+b"));
        let diff = f.shadow.diff(&id, ":colon.md").unwrap();
        assert!(diff.contains("+b") && !diff.contains("todo"), "{diff}");
        assert_eq!(f.shadow.diff(&id, "*.md").unwrap(), "");
    }

    #[test]
    fn files_that_the_user_git_ignores_are_saved_and_restored() {
        let f = folder("gitignore");
        fs::write(f.notes.join(".gitignore"), "private.md\n").unwrap();
        fs::write(f.notes.join("private.md"), "secret").unwrap();
        let id = f.shadow.checkpoint(&[]).unwrap();
        fs::remove_file(f.notes.join("private.md")).unwrap();
        f.shadow.restore(&id, &[]).unwrap();
        assert_eq!(read(f.notes.join("private.md")).as_deref(), Some("secret"));
    }

    #[test]
    fn restore_keeps_the_bytes_of_files_despite_gitattributes() {
        let f = folder("attributes");
        fs::write(
            f.notes.join(".gitattributes"),
            "* text eol=crlf\n*.md ident\n",
        )
        .unwrap();
        fs::write(f.notes.join("a.md"), "$Id$\nline\n").unwrap();
        let id = f.shadow.checkpoint(&[]).unwrap();
        fs::write(f.notes.join("a.md"), "changed").unwrap();
        f.shadow.restore(&id, &[]).unwrap();
        assert_eq!(read(f.notes.join("a.md")).as_deref(), Some("$Id$\nline\n"));
    }

    #[test]
    fn nested_repositories_are_left_out() {
        let f = folder("nested");
        let empty = f.notes.join("empty-repo");
        fs::create_dir_all(&empty).unwrap();
        user_git(&empty, &["init", "-q"]);
        let full = f.notes.join("sub/full-repo");
        fs::create_dir_all(&full).unwrap();
        user_git(&full, &["init", "-q"]);
        fs::write(full.join("x.md"), "x").unwrap();
        user_git(&full, &["add", "x.md"]);
        user_git(&full, &["commit", "-q", "-m", "x"]);

        let id = f.shadow.checkpoint(&[]).unwrap();
        fs::write(full.join("x.md"), "changed in the nested repo").unwrap();
        fs::write(f.notes.join("a.md"), "changed").unwrap();
        f.shadow.restore(&id, &[]).unwrap();

        assert_eq!(read(f.notes.join("a.md")).as_deref(), Some("# A\n\nOne\n"));
        assert_eq!(
            read(full.join("x.md")).as_deref(),
            Some("changed in the nested repo")
        );
        assert_eq!(user_git(&full, &["status", "--porcelain"]), " M x.md\n");
    }

    #[test]
    fn a_folder_that_becomes_a_repository_later_is_not_restored() {
        let f = folder("late-repo");
        let project = f.notes.join("proj");
        fs::create_dir_all(&project).unwrap();
        fs::write(project.join("x.md"), "0").unwrap();
        let id = f.shadow.checkpoint(&[]).unwrap();
        fs::write(project.join("x.md"), "1").unwrap();
        f.shadow.checkpoint(&[]).unwrap();
        user_git(&project, &["init", "-q"]);
        fs::write(project.join("x.md"), "2").unwrap();

        f.shadow.restore(&id, &[]).unwrap();

        assert_eq!(read(project.join("x.md")).as_deref(), Some("2"));
        assert_eq!(f.shadow.changes(&id, &[]).unwrap(), vec![]);
    }

    #[test]
    fn reading_changes_does_not_add_checkpoints() {
        let f = folder("read-only");
        let id = f.shadow.checkpoint(&[]).unwrap();
        fs::write(f.notes.join("a.md"), "changed").unwrap();
        f.shadow.changes(&id, &[]).unwrap();
        f.shadow.diff(&id, "a.md").unwrap();
        assert_eq!(f.shadow.git(&["rev-parse", "HEAD"]).unwrap().trim(), id);
    }
}
