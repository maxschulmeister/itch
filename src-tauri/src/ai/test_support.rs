//! Helpers for the backend tests: requests, event sinks and fake tools.

use super::{AiEvent, PromptRequest, SessionKind, Sink};
use std::sync::mpsc::Receiver;
use std::sync::Mutex;
use std::time::Duration;

pub fn request(selection: Option<&str>) -> PromptRequest {
    PromptRequest {
        instruction: "Make it shorter".to_string(),
        before: "# Title\n\nIntro ".to_string(),
        after: " outro.\n".to_string(),
        selection: selection.map(str::to_string),
        thinking: None,
        model: None,
        read_only: false,
        kind: SessionKind::Inline,
        tools: None,
    }
}

pub fn channel_sink() -> (Sink, Receiver<AiEvent>) {
    let (tx, rx) = std::sync::mpsc::channel();
    let tx = Mutex::new(tx);
    let sink: Sink = Box::new(move |event| {
        let _ = tx.lock().unwrap().send(event);
    });
    (sink, rx)
}

/// Collects events until the run ends. Returns the streamed text (without
/// reasoning) and the last event.
pub fn collect_run(rx: &Receiver<AiEvent>) -> (String, AiEvent) {
    let mut streamed = String::new();
    loop {
        let event = rx
            .recv_timeout(Duration::from_secs(120))
            .expect("run did not end");
        match event {
            AiEvent::Delta { text } => streamed.push_str(&text),
            AiEvent::Reasoning { .. } => {}
            end => return (streamed, end),
        }
    }
}

/// Collects all events of a run, until and with its last event.
pub fn collect_events(rx: &Receiver<AiEvent>, timeout: Duration) -> Vec<AiEvent> {
    let mut events = Vec::new();
    loop {
        let event = rx.recv_timeout(timeout).expect("run did not end");
        let end = event.ends_run();
        events.push(event);
        if end {
            return events;
        }
    }
}

/// A temporary file or folder that is removed on drop, for fake tool
/// scripts, logs and storage tests.
pub struct TempFile {
    pub path: std::path::PathBuf,
}

impl TempFile {
    pub fn new(name: &str) -> Self {
        static COUNTER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let path =
            std::env::temp_dir().join(format!("itch-test-{name}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_file(&path);
        Self { path }
    }

    pub fn read(&self) -> String {
        std::fs::read_to_string(&self.path).unwrap_or_default()
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        if self.path.is_dir() {
            let _ = std::fs::remove_dir_all(&self.path);
        } else {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// An executable shell script with `body`. Returns the file and its path.
#[cfg(unix)]
pub fn fake_tool(body: &str) -> (TempFile, String) {
    use std::os::unix::fs::PermissionsExt;
    let file = TempFile::new("tool.sh");
    std::fs::write(&file.path, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&file.path, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = file.path.to_string_lossy().into_owned();
    (file, path)
}

/// True while the process `pid` runs.
#[cfg(unix)]
pub fn is_running(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .status()
        .unwrap()
        .success()
}
