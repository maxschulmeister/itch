//! Chats of the AI panel, stored per notes folder outside the folder:
//! `{app_data}/chats/{folder-key}/{chat-id}/chat.json` (metadata) and
//! `messages.json` (assistant-ui message items, opaque to Itch). The chats
//! of a file window are in `{app_data}/file-chats/{file-key}`, the chats of
//! a library without a notes folder (connection documents only) in
//! `{app_data}/library-chats`.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use tauri::State;

use crate::AppState;

/// Metadata of one chat.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Chat {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub archived: bool,
    /// assistant-ui custom thread metadata, for example the model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom: Option<Map<String, Value>>,
    /// Milliseconds since the Unix epoch.
    pub created_at: i64,
    /// Time of the last message. Sorts the chat list.
    pub updated_at: i64,
}

/// One message of the assistant-ui message tree.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageItem {
    pub parent_id: Option<String>,
    pub message: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_config: Option<Value>,
}

const CHAT_FILE: &str = "chat.json";
const MESSAGES_FILE: &str = "messages.json";

/// Serializes changes, so that two appends do not lose a message.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

fn write_lock() -> MutexGuard<'static, ()> {
    WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The folder of chat `id`. Fails for ids that are not a plain name, so that
/// no path leaves `dir`.
fn chat_dir(dir: &Path, id: &str) -> Result<PathBuf, String> {
    let valid = !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if valid {
        Ok(dir.join(id))
    } else {
        Err(format!("Invalid chat id: {id:?}"))
    }
}

fn read<T: DeserializeOwned>(path: &Path) -> Result<T, String> {
    let content =
        std::fs::read_to_string(path).map_err(|e| format!("Could not read the chat: {e}"))?;
    serde_json::from_str(&content).map_err(|e| format!("The chat file is broken: {e}"))
}

/// Writes and syncs a temporary file, then renames it, so that a crash or a
/// power loss does not leave a half-written file.
fn write<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let content = serde_json::to_vec(value).map_err(|e| format!("Could not save the chat: {e}"))?;
    let temp = path.with_extension("json.tmp");
    std::fs::File::create(&temp)
        .and_then(|mut file| {
            file.write_all(&content)?;
            file.sync_all()
        })
        .and_then(|_| std::fs::rename(&temp, path))
        .map_err(|e| format!("Could not save the chat: {e}"))
}

fn change_chat(dir: &Path, id: &str, change: impl FnOnce(&mut Chat)) -> Result<(), String> {
    let path = chat_dir(dir, id)?.join(CHAT_FILE);
    let _lock = write_lock();
    let mut chat = read(&path)?;
    change(&mut chat);
    write(&path, &chat)
}

/// The id of a stored message. assistant-ui gives each message one.
fn message_id(item: &MessageItem) -> Option<&str> {
    item.message.get("id")?.as_str()
}

/// A new id: the time in nanoseconds and a counter, in hex.
fn new_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = chrono::Utc::now().timestamp_nanos_opt().unwrap_or_default();
    format!("{nanos:x}{:x}", COUNTER.fetch_add(1, Ordering::Relaxed))
}

pub fn create(dir: &Path, custom: Option<Map<String, Value>>) -> Result<Chat, String> {
    let _lock = write_lock();
    std::fs::create_dir_all(dir).map_err(|e| format!("Could not create the chats folder: {e}"))?;
    let id = new_id();
    let path = chat_dir(dir, &id)?;
    std::fs::create_dir(&path).map_err(|e| format!("Could not create the chat: {e}"))?;
    let now = now_ms();
    let chat = Chat {
        id,
        title: None,
        archived: false,
        custom,
        created_at: now,
        updated_at: now,
    };
    write(&path.join(MESSAGES_FILE), &Vec::<MessageItem>::new())?;
    write(&path.join(CHAT_FILE), &chat)?;
    Ok(chat)
}

/// All readable chats, the chat with the newest message first.
pub fn list(dir: &Path) -> Vec<Chat> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut chats: Vec<Chat> = entries
        .flatten()
        .filter_map(|entry| read(&entry.path().join(CHAT_FILE)).ok())
        .collect();
    chats.sort_by(|a, b| {
        (b.updated_at, b.created_at, &b.id).cmp(&(a.updated_at, a.created_at, &a.id))
    });
    chats
}

pub fn get(dir: &Path, id: &str) -> Result<Chat, String> {
    read(&chat_dir(dir, id)?.join(CHAT_FILE))
}

pub fn rename(dir: &Path, id: &str, title: &str) -> Result<(), String> {
    change_chat(dir, id, |chat| chat.title = Some(title.to_string()))
}

pub fn set_archived(dir: &Path, id: &str, archived: bool) -> Result<(), String> {
    change_chat(dir, id, |chat| chat.archived = archived)
}

pub fn set_custom(dir: &Path, id: &str, custom: Option<Map<String, Value>>) -> Result<(), String> {
    change_chat(dir, id, |chat| chat.custom = custom)
}

/// Deletes `path` with all its content. A missing folder is not an error.
fn remove_dir(path: &Path, error: &str) -> Result<(), String> {
    let _lock = write_lock();
    match std::fs::remove_dir_all(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(format!("{error}: {e}")),
        _ => Ok(()),
    }
}

/// Deletes chat `id`. A missing chat is not an error.
pub fn delete(dir: &Path, id: &str) -> Result<(), String> {
    remove_dir(&chat_dir(dir, id)?, "Could not delete the chat")
}

pub fn messages(dir: &Path, id: &str) -> Result<Vec<MessageItem>, String> {
    read(&chat_dir(dir, id)?.join(MESSAGES_FILE))
}

/// Adds a message, or replaces the message with the same id.
pub fn append(dir: &Path, id: &str, item: MessageItem) -> Result<(), String> {
    let new_id = message_id(&item)
        .filter(|id| !id.is_empty())
        .ok_or("A chat message needs an id.")?
        .to_string();
    let path = chat_dir(dir, id)?;
    let _lock = write_lock();
    let mut chat: Chat = read(&path.join(CHAT_FILE))?;
    let mut items: Vec<MessageItem> = read(&path.join(MESSAGES_FILE))?;
    match items.iter().position(|i| message_id(i) == Some(&new_id)) {
        Some(index) => items[index] = item,
        None => items.push(item),
    }
    write(&path.join(MESSAGES_FILE), &items)?;
    chat.updated_at = now_ms().max(chat.updated_at + 1);
    write(&path.join(CHAT_FILE), &chat)
}

/// The chats of a file outside the notes folder, per file path. The path
/// only names the folder: Itch does not read the file here.
pub(crate) fn file_chats_dir(app_data: &Path, file: &str) -> PathBuf {
    app_data
        .join("file-chats")
        .join(crate::storage::folder_key_of(file))
}

/// The chats folder of `file`, else of the notes folder, else of the library
/// without a notes folder.
pub(crate) fn chats_dir(
    app_data: &Path,
    file: Option<&str>,
    notes_folder: Option<&str>,
) -> PathBuf {
    match (file, notes_folder) {
        (Some(file), _) => file_chats_dir(app_data, file),
        (None, Some(folder)) => app_data
            .join("chats")
            .join(crate::storage::folder_key_of(folder)),
        (None, None) => app_data.join("library-chats"),
    }
}

/// Moves the chats in `from` to `to`, for example when an untitled file is
/// saved. The chats in `to` stay.
pub(crate) fn move_chats(from: &Path, to: &Path) -> Result<(), String> {
    if !from.exists() {
        return Ok(());
    }
    let _lock = write_lock();
    let failed = |e: std::io::Error| format!("Could not move the chats: {e}");
    if !to.exists() {
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent).map_err(failed)?;
        }
        return std::fs::rename(from, to).map_err(failed);
    }
    for entry in std::fs::read_dir(from).map_err(failed)?.flatten() {
        let target = to.join(entry.file_name());
        if !target.exists() {
            std::fs::rename(entry.path(), target).map_err(failed)?;
        }
    }
    std::fs::remove_dir_all(from).map_err(failed)
}

/// Deletes all chats in `dir`, for example of an untitled file that the
/// user does not save.
pub(crate) fn delete_chats(dir: &Path) -> Result<(), String> {
    remove_dir(dir, "Could not delete the chats")
}

/// Runs `f` on the chats folder (`chats_dir`) of `file` or the open notes
/// folder, in a blocking thread.
async fn with_chats<T: Send + 'static>(
    app_state: State<'_, AppState>,
    file: Option<String>,
    f: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let app_data = app_state.app_data_dir.clone();
    let notes_folder = app_state
        .app_config
        .read()
        .expect("app_config read lock")
        .notes_folder
        .clone();
    // The key canonicalizes the path: file system work, as `f`.
    tauri::async_runtime::spawn_blocking(move || {
        f(&chats_dir(
            &app_data,
            file.as_deref(),
            notes_folder.as_deref(),
        ))
    })
    .await
    .map_err(|e| format!("The AI chat storage failed: {e}"))?
}

#[tauri::command]
pub async fn ai_chat_list(
    app_state: State<'_, AppState>,
    file: Option<String>,
) -> Result<Vec<Chat>, String> {
    with_chats(app_state, file, |dir| Ok(list(dir))).await
}

#[tauri::command]
pub async fn ai_chat_create(
    app_state: State<'_, AppState>,
    file: Option<String>,
    custom: Option<Map<String, Value>>,
) -> Result<Chat, String> {
    with_chats(app_state, file, move |dir| create(dir, custom)).await
}

#[tauri::command]
pub async fn ai_chat_get(
    app_state: State<'_, AppState>,
    file: Option<String>,
    id: String,
) -> Result<Chat, String> {
    with_chats(app_state, file, move |dir| get(dir, &id)).await
}

#[tauri::command]
pub async fn ai_chat_rename(
    app_state: State<'_, AppState>,
    file: Option<String>,
    id: String,
    title: String,
) -> Result<(), String> {
    with_chats(app_state, file, move |dir| rename(dir, &id, &title)).await
}

#[tauri::command]
pub async fn ai_chat_set_archived(
    app_state: State<'_, AppState>,
    file: Option<String>,
    id: String,
    archived: bool,
) -> Result<(), String> {
    with_chats(app_state, file, move |dir| set_archived(dir, &id, archived)).await
}

#[tauri::command]
pub async fn ai_chat_set_custom(
    app_state: State<'_, AppState>,
    file: Option<String>,
    id: String,
    custom: Option<Map<String, Value>>,
) -> Result<(), String> {
    with_chats(app_state, file, move |dir| set_custom(dir, &id, custom)).await
}

#[tauri::command]
pub async fn ai_chat_delete(
    app_state: State<'_, AppState>,
    file: Option<String>,
    id: String,
) -> Result<(), String> {
    with_chats(app_state, file, move |dir| delete(dir, &id)).await
}

#[tauri::command]
pub async fn ai_chat_messages(
    app_state: State<'_, AppState>,
    file: Option<String>,
    id: String,
) -> Result<Vec<MessageItem>, String> {
    with_chats(app_state, file, move |dir| messages(dir, &id)).await
}

#[tauri::command]
pub async fn ai_chat_append(
    app_state: State<'_, AppState>,
    file: Option<String>,
    id: String,
    item: MessageItem,
) -> Result<(), String> {
    with_chats(app_state, file, move |dir| append(dir, &id, item)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    use crate::ai::test_support::TempFile;

    fn item(parent: Option<&str>, id: &str, text: &str) -> MessageItem {
        MessageItem {
            parent_id: parent.map(str::to_string),
            message:
                json!({ "id": id, "role": "user", "content": [{ "type": "text", "text": text }] })
                    .as_object()
                    .unwrap()
                    .clone(),
            run_config: None,
        }
    }

    #[test]
    fn each_file_has_its_own_chats_apart_from_the_notes_folder() {
        let app_data = Path::new("/data");
        let a = file_chats_dir(app_data, "/files/a.md");
        assert!(a.starts_with("/data/file-chats"));
        assert_ne!(a, file_chats_dir(app_data, "/files/b.md"));
        assert_eq!(a, file_chats_dir(app_data, "/files/a.md"));
    }

    #[test]
    fn without_a_file_and_a_notes_folder_the_library_has_its_own_chats() {
        let app_data = Path::new("/data");
        let library = chats_dir(app_data, None, None);
        assert!(library.starts_with("/data"));
        assert_ne!(library, chats_dir(app_data, None, Some("/notes")));
        assert_ne!(library, chats_dir(app_data, Some("/files/a.md"), None));
        assert_eq!(
            chats_dir(app_data, None, Some("/notes")),
            app_data
                .join("chats")
                .join(crate::storage::folder_key_of("/notes"))
        );
        assert_eq!(
            chats_dir(app_data, Some("/files/a.md"), Some("/notes")),
            file_chats_dir(app_data, "/files/a.md")
        );
    }

    #[test]
    fn moving_chats_keeps_them_and_joins_the_chats_of_the_target() {
        let temp = TempFile::new("chats-move");
        let (from, to) = (temp.path.join("from"), temp.path.join("to"));
        let moved = create(&from, None).unwrap();
        move_chats(&from, &to).unwrap();
        assert!(!from.exists());
        assert_eq!(list(&to), vec![moved.clone()]);

        let other = temp.path.join("other");
        let joined = create(&other, None).unwrap();
        move_chats(&other, &to).unwrap();
        let mut ids: Vec<String> = list(&to).into_iter().map(|chat| chat.id).collect();
        ids.sort();
        let mut expected = vec![moved.id, joined.id];
        expected.sort();
        assert_eq!(ids, expected);
        // No chats: nothing to do.
        move_chats(&temp.path.join("none"), &to).unwrap();
    }

    #[test]
    fn deleting_chats_removes_them() {
        let temp = TempFile::new("chats-delete");
        let dir = temp.path.join("chats");
        create(&dir, None).unwrap();
        delete_chats(&dir).unwrap();
        assert!(!dir.exists());
        delete_chats(&dir).unwrap();
    }

    fn custom(value: Value) -> Option<Map<String, Value>> {
        value.as_object().cloned()
    }

    #[test]
    fn a_new_chat_is_listed_and_can_be_read() {
        let temp = TempFile::new("chats-new");
        let dir = temp.path.clone();
        let chat = create(&dir, custom(json!({ "provider": "pi" }))).unwrap();
        assert_eq!(chat.title, None);
        assert!(!chat.archived);
        assert_eq!(chat.custom, custom(json!({ "provider": "pi" })));
        assert_eq!(list(&dir), vec![chat.clone()]);
        assert_eq!(get(&dir, &chat.id).unwrap(), chat);
        assert_eq!(messages(&dir, &chat.id).unwrap(), vec![]);
    }

    #[test]
    fn messages_keep_their_tree_and_order() {
        let temp = TempFile::new("chats-messages");
        let dir = temp.path.clone();
        let chat = create(&dir, None).unwrap();
        let items = vec![
            item(None, "m1", "Hi"),
            item(Some("m1"), "m2", "Hello"),
            item(Some("m1"), "m3", "Hello again"),
        ];
        for i in &items {
            append(&dir, &chat.id, i.clone()).unwrap();
        }
        assert_eq!(messages(&dir, &chat.id).unwrap(), items);
    }

    #[test]
    fn appending_a_known_message_replaces_it() {
        let temp = TempFile::new("chats-replace");
        let dir = temp.path.clone();
        let chat = create(&dir, None).unwrap();
        append(&dir, &chat.id, item(None, "m1", "draft")).unwrap();
        append(&dir, &chat.id, item(None, "m1", "final")).unwrap();
        assert_eq!(
            messages(&dir, &chat.id).unwrap(),
            vec![item(None, "m1", "final")]
        );
    }

    #[test]
    fn the_chat_with_the_newest_message_comes_first() {
        let temp = TempFile::new("chats-order");
        let dir = temp.path.clone();
        let older = create(&dir, None).unwrap();
        let newer = create(&dir, None).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(5));
        append(&dir, &older.id, item(None, "m1", "Hi")).unwrap();
        let ids: Vec<String> = list(&dir).into_iter().map(|c| c.id).collect();
        assert_eq!(ids, vec![older.id.clone(), newer.id]);
        assert!(get(&dir, &older.id).unwrap().updated_at > older.updated_at);
    }

    #[test]
    fn title_archive_and_custom_changes_are_kept() {
        let temp = TempFile::new("chats-metadata");
        let dir = temp.path.clone();
        let chat = create(&dir, custom(json!({ "a": 1 }))).unwrap();
        rename(&dir, &chat.id, "Plan").unwrap();
        set_archived(&dir, &chat.id, true).unwrap();
        set_custom(&dir, &chat.id, custom(json!({ "b": 2 }))).unwrap();
        let changed = get(&dir, &chat.id).unwrap();
        assert_eq!(changed.title.as_deref(), Some("Plan"));
        assert!(changed.archived);
        assert_eq!(changed.custom, custom(json!({ "b": 2 })));
        assert_eq!(changed.updated_at, chat.updated_at);
        set_custom(&dir, &chat.id, None).unwrap();
        assert_eq!(get(&dir, &chat.id).unwrap().custom, None);
    }

    #[test]
    fn a_deleted_chat_is_gone() {
        let temp = TempFile::new("chats-delete");
        let dir = temp.path.clone();
        let chat = create(&dir, None).unwrap();
        append(&dir, &chat.id, item(None, "m1", "Hi")).unwrap();
        delete(&dir, &chat.id).unwrap();
        assert_eq!(list(&dir), vec![]);
        assert!(get(&dir, &chat.id).is_err());
        assert!(append(&dir, &chat.id, item(None, "m2", "Hi")).is_err());
        assert_eq!(delete(&dir, &chat.id), Ok(()));
    }

    #[test]
    fn ids_cannot_leave_the_chats_folder() {
        let temp = TempFile::new("chats-ids");
        let dir = temp.path.clone();
        std::fs::create_dir_all(dir.join("x")).unwrap();
        for id in ["", "..", "../x", "a/b", "a\\b", "."] {
            assert!(get(&dir, id).is_err(), "{id:?}");
            assert!(delete(&dir, id).is_err(), "{id:?}");
        }
        assert!(dir.join("x").exists());
    }

    #[test]
    fn the_run_config_of_a_message_is_kept() {
        let temp = TempFile::new("chats-run-config");
        let dir = temp.path.clone();
        let chat = create(&dir, None).unwrap();
        let sent = json!({
            "parentId": null,
            "message": { "id": "m1", "role": "assistant", "content": [] },
            "runConfig": { "custom": { "model": "x" } },
        });
        let item: MessageItem = serde_json::from_value(sent.clone()).unwrap();
        append(&dir, &chat.id, item).unwrap();
        let stored = serde_json::to_value(messages(&dir, &chat.id).unwrap()).unwrap();
        assert_eq!(stored, json!([sent]));
    }

    #[test]
    fn a_message_needs_an_id() {
        let temp = TempFile::new("chats-message-id");
        let dir = temp.path.clone();
        let chat = create(&dir, None).unwrap();
        let mut bad = item(None, "m1", "Hi");
        bad.message.remove("id");
        assert!(append(&dir, &chat.id, bad).is_err());
    }

    #[test]
    fn a_broken_chat_does_not_hide_the_others() {
        let temp = TempFile::new("chats-broken");
        let dir = temp.path.clone();
        let chat = create(&dir, None).unwrap();
        std::fs::create_dir_all(dir.join("broken")).unwrap();
        std::fs::write(dir.join("broken").join("chat.json"), "{").unwrap();
        assert_eq!(list(&dir), vec![chat]);
    }
}
