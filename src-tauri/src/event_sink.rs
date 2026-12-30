//! Narrow outbound event seam decoupling core logic and unit tests from
//! Tauri's concrete `AppHandle`.

use serde_json::Value;

/// Outbound IPC event sink. `TauriEventSink::emit` is the sole production
/// `tauri::Emitter::emit` call site in the crate.
pub trait EventSink: Send + Sync {
    fn emit(&self, event: &str, payload: Value);
}

/// Production event sink backed by a Tauri `AppHandle`.
///
/// When stored inside a Tauri-managed `AppContext`, this forms an intentional
/// process-lifetime `Arc` cycle (`AppManager -> StateManager -> AppContext ->
/// TauriEventSink -> AppHandle`). `TauriEventSink` itself adds no extra lock
/// (avoiding additional contention on `pty-output`), while Tauri's
/// `AppHandle::emit` acquires internal webview/listener locks and must never be
/// called from a Win32 window subclass callback. In production, `quit_ready` and
/// `apply_update` explicitly call `drain_config_writes(&ctx)` before
/// `std::process::exit(0)`, whereas the 15s close watchdog exits directly
/// without draining. Unit tests use the acyclic `RecordingEventSink`, allowing
/// `ConfigWriteQueue::drop` to join cleanly.
pub struct TauriEventSink {
    app: tauri::AppHandle,
}

impl TauriEventSink {
    pub fn new(app: tauri::AppHandle) -> Self {
        Self { app }
    }
}

impl EventSink for TauriEventSink {
    fn emit(&self, event: &str, payload: Value) {
        use tauri::Emitter;
        let _ = self.app.emit(event, payload);
    }
}

/// Thread-safe recording sink for unit tests.
#[cfg(test)]
#[derive(Default)]
pub struct RecordingEventSink {
    events: parking_lot::Mutex<Vec<(String, Value)>>,
}

#[cfg(test)]
impl RecordingEventSink {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn events(&self) -> Vec<(String, Value)> {
        self.events.lock().clone()
    }

    pub fn take(&self) -> Vec<(String, Value)> {
        std::mem::take(&mut *self.events.lock())
    }

    pub fn clear(&self) {
        self.events.lock().clear();
    }
}

#[cfg(test)]
impl EventSink for RecordingEventSink {
    fn emit(&self, event: &str, payload: Value) {
        self.events.lock().push((event.to_string(), payload));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recording_event_sink_captures_takes_and_clears() {
        let sink = RecordingEventSink::new();
        sink.emit("alpha", json!({ "n": 1 }));
        sink.emit("beta", json!(null));
        assert_eq!(
            sink.events(),
            vec![
                ("alpha".to_string(), json!({ "n": 1 })),
                ("beta".to_string(), Value::Null),
            ]
        );
        assert_eq!(sink.take().len(), 2);
        assert!(sink.events().is_empty());
        sink.emit("gamma", json!("ok"));
        sink.clear();
        assert!(sink.events().is_empty());
    }
}
