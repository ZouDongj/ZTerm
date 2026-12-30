//! Shared per-application runtime state managed via Tauri state and unit-test fixtures.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use parking_lot::Mutex;

use crate::config_store::ConfigRuntime;
use crate::event_sink::EventSink;
#[cfg(test)]
use crate::event_sink::RecordingEventSink;
use crate::zterm::{QuitFlowState, UpdateDlState};

/// Per-application monotonically increasing ID generators for local PTY, SSH,
/// and credential handles.
pub struct SessionCounters {
    local: AtomicU64,
    ssh: AtomicU64,
    cred: AtomicU64,
}

impl SessionCounters {
    pub fn new() -> Self {
        Self {
            local: AtomicU64::new(1),
            ssh: AtomicU64::new(1),
            cred: AtomicU64::new(1),
        }
    }

    pub fn next_local_id(&self) -> String {
        format!("local_{}", self.local.fetch_add(1, Ordering::SeqCst))
    }

    pub fn next_ssh_id(&self) -> String {
        format!("ssh_{}", self.ssh.fetch_add(1, Ordering::SeqCst))
    }

    pub fn next_cred_id(&self) -> String {
        format!("cred_{}", self.cred.fetch_add(1, Ordering::SeqCst))
    }
}

impl Default for SessionCounters {
    fn default() -> Self {
        Self::new()
    }
}

/// Application-scoped runtime state managed by Tauri and constructed directly
/// in isolated unit tests.
pub struct AppContext {
    pub sink: Arc<dyn EventSink>,
    pub counters: SessionCounters,
    pub(crate) config: ConfigRuntime,
    pub(crate) update_dl: Mutex<UpdateDlState>,
    pub(crate) quit_flow: Mutex<QuitFlowState>,
    pub(crate) clipboard_lock: Mutex<()>,
}

impl AppContext {
    pub fn new(sink: Arc<dyn EventSink>) -> Arc<Self> {
        Arc::new(Self {
            sink,
            counters: SessionCounters::new(),
            config: ConfigRuntime::new(),
            update_dl: Mutex::new(UpdateDlState::idle()),
            quit_flow: Mutex::new(QuitFlowState::new()),
            clipboard_lock: Mutex::new(()),
        })
    }

    #[cfg(test)]
    pub fn for_test() -> Arc<Self> {
        Self::new(Arc::new(RecordingEventSink::new()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_counters_are_isolated_per_context() {
        let a = AppContext::for_test();
        let b = AppContext::for_test();

        assert_eq!(a.counters.next_local_id(), "local_1");
        assert_eq!(a.counters.next_local_id(), "local_2");
        assert_eq!(a.counters.next_ssh_id(), "ssh_1");
        assert_eq!(a.counters.next_cred_id(), "cred_1");

        assert_eq!(b.counters.next_local_id(), "local_1");
        assert_eq!(b.counters.next_ssh_id(), "ssh_1");
        assert_eq!(b.counters.next_cred_id(), "cred_1");
    }
}
