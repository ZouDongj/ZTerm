//! High-resolution coalescing timers for Windows PTY and SSH output batching.
//!
//! Tokio's timer wheel on Windows relies on IOCP `GetQueuedCompletionStatusEx`,
//! whose timeout snaps to the ~15.625 ms system clock tick unless a process
//! raises its timer resolution via `timeBeginPeriod`. ZTerm intentionally avoids
//! `timeBeginPeriod` (which increases system power draw); instead, both
//! `LocalPtyOutbox` and `PreciseSleep` share `WinCoalesceWaiter`, backed by
//! `CREATE_WAITABLE_TIMER_HIGH_RESOLUTION` (~0.5 ms kernel resolution, ~4.4 ms
//! actual 4 ms coalescing latency) paired with a manual-reset wake event for
//! zero-wakeup idle parking and sub-millisecond preemption.

#[cfg(windows)]
use std::cmp::Reverse;
#[cfg(windows)]
use std::collections::{BinaryHeap, HashMap};
use std::future::Future;
use std::pin::Pin;
#[cfg(windows)]
use std::sync::{Arc, OnceLock};
#[cfg(windows)]
use std::task::Waker;
use std::task::{Context, Poll};
#[cfg(any(windows, test))]
use std::time::Duration;
use std::time::Instant;

#[cfg(windows)]
use parking_lot::{Condvar, Mutex};

/// Converts a positive duration into a negative 100-nanosecond relative due
/// time for Win32 `SetWaitableTimer`. Rounds sub-100ns durations up so non-zero
/// waits stay strictly negative (relative), and clamps before negation so
/// arbitrarily large durations cannot overflow `i64`.
#[cfg(any(windows, test))]
pub(crate) fn duration_to_relative_due_time_100ns(d: Duration) -> i64 {
    let ticks_u128 = d.as_nanos().saturating_add(99) / 100;
    let clamped = ticks_u128.clamp(1, i64::MAX as u128) as i64;
    -clamped
}

#[cfg(windows)]
mod win_waiter {
    use super::{duration_to_relative_due_time_100ns, Duration};
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{
        CancelWaitableTimer, CreateEventW, CreateWaitableTimerExW, CreateWaitableTimerW,
        ResetEvent, SetEvent, SetWaitableTimer, WaitForMultipleObjects, WaitForSingleObject,
        CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, CREATE_WAITABLE_TIMER_MANUAL_RESET, INFINITE,
        SYNCHRONIZATION_SYNCHRONIZE, TIMER_MODIFY_STATE,
    };
    use windows_core::PCWSTR;

    /// Owned Win32 kernel synchronization handle closed automatically on drop.
    struct WinHandle(HANDLE);

    // SAFETY: Win32 Event and WaitableTimer kernel handles are safe to share
    // and signal/wait across threads; `CloseHandle` executes exclusively in
    // `Drop::drop(&mut self)` once all references have been released.
    unsafe impl Send for WinHandle {}
    unsafe impl Sync for WinHandle {}

    impl Drop for WinHandle {
        fn drop(&mut self) {
            if !self.0.is_invalid() {
                // SAFETY: `self.0` is a valid owned kernel handle and `Drop`
                // runs once with unique `&mut self` access.
                let _ = unsafe { CloseHandle(self.0) };
            }
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub(crate) enum WaitOutcome {
        Woken,
        TimedOut,
        Failed,
    }

    /// High-resolution coalescing waiter shared by `LocalPtyOutbox` and
    /// `PreciseTimerDriver` on Windows.
    ///
    /// `parking_lot::Condvar::wait_until` backs onto Win32 `WaitOnAddress` and
    /// Tokio's timer backs onto `GetQueuedCompletionStatusEx`, both of whose
    /// timeouts snap to the ~15.6 ms system clock tick unless system timer
    /// resolution has been raised. Pairing a high-resolution waitable timer
    /// (`CREATE_WAITABLE_TIMER_HIGH_RESOLUTION`, falling back to a standard
    /// waitable timer on pre-Win10-1803 builds) with a manual-reset wake event
    /// preserves ~4 ms coalescing latency while waking in sub-millisecond time
    /// on early preemption or threshold/EOF signals and parking with zero
    /// timer wakeups while idle.
    pub(crate) struct WinCoalesceWaiter {
        wake_event: WinHandle,
        timer: WinHandle,
    }

    impl WinCoalesceWaiter {
        pub(crate) fn new() -> Option<Self> {
            // SAFETY: NULL security attributes and unnamed timer create a
            // private anonymous kernel timer owned by this struct.
            let timer_handle = unsafe {
                CreateWaitableTimerExW(
                    None,
                    PCWSTR::null(),
                    CREATE_WAITABLE_TIMER_MANUAL_RESET | CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                    SYNCHRONIZATION_SYNCHRONIZE.0 | TIMER_MODIFY_STATE.0,
                )
                .or_else(|_| CreateWaitableTimerW(None, true, PCWSTR::null()))
            }
            .ok()?;
            // Wrap immediately so any later failure still closes the timer handle.
            let timer = WinHandle(timer_handle);

            // SAFETY: NULL security attributes and unnamed manual-reset event
            // create a private anonymous kernel event owned by this struct.
            let event_handle = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.ok()?;
            let wake_event = WinHandle(event_handle);

            Some(Self { wake_event, timer })
        }

        /// Signal the manual-reset wake event. Callers must hold their state
        /// mutex so wake transitions are strictly ordered with `reset_wake()`
        /// and cannot be lost.
        pub(crate) fn signal_wake(&self) {
            // SAFETY: `self.wake_event.0` is a live Event handle for `&self`.
            let _ = unsafe { SetEvent(self.wake_event.0) };
        }

        /// Clear the wake event before releasing the state mutex to wait.
        /// Callers must hold their state mutex after checking the wait predicate.
        pub(crate) fn reset_wake(&self) -> bool {
            // SAFETY: `self.wake_event.0` is a live Event handle for `&self`.
            unsafe { ResetEvent(self.wake_event.0) }.is_ok()
        }

        /// Block indefinitely until `wake_event` is signaled, without arming
        /// any kernel timer (true zero-wakeup idle parking). Called unlocked by
        /// the single consumer thread.
        pub(crate) fn wait_wake_only(&self) -> WaitOutcome {
            // SAFETY: `self.wake_event.0` stays live for the full borrow of `&self`.
            let res = unsafe { WaitForSingleObject(self.wake_event.0, INFINITE) };
            if res == WAIT_OBJECT_0 {
                WaitOutcome::Woken
            } else {
                WaitOutcome::Failed
            }
        }

        /// Arm the one-shot timer for `remaining` and block until either
        /// `wake_event` is signaled or the timer expires. Called unlocked by
        /// the single consumer thread.
        pub(crate) fn wait_for(&self, remaining: Duration) -> WaitOutcome {
            let due_time = duration_to_relative_due_time_100ns(remaining);
            // SAFETY: `self.timer.0` is a live WaitableTimer handle and
            // `due_time` points to a valid stack `i64` for the duration of the call.
            if unsafe { SetWaitableTimer(self.timer.0, &due_time, 0, None, None, false) }.is_err() {
                return WaitOutcome::Failed;
            }

            // Place `wake_event` at index 0: when both handles are signaled,
            // `WaitForMultipleObjects` returns the lowest index.
            let handles = [self.wake_event.0, self.timer.0];
            // SAFETY: Both handles stay live for the full borrow of `&self`.
            let res = unsafe { WaitForMultipleObjects(&handles, false, INFINITE) };
            if res == WAIT_OBJECT_0 {
                // Cancel the still-armed timer so it does not fire needlessly
                // after an early wake.
                // SAFETY: `self.timer.0` is a live WaitableTimer handle.
                let _ = unsafe { CancelWaitableTimer(self.timer.0) };
                WaitOutcome::Woken
            } else if res.0 == WAIT_OBJECT_0.0 + 1 {
                WaitOutcome::TimedOut
            } else {
                // SAFETY: `self.timer.0` is a live WaitableTimer handle.
                let _ = unsafe { CancelWaitableTimer(self.timer.0) };
                WaitOutcome::Failed
            }
        }
    }
}

#[cfg(windows)]
pub(crate) use win_waiter::{WaitOutcome, WinCoalesceWaiter};

/// Minimum heap length before cancelled tombstones trigger an O(live) retain pass.
#[cfg(windows)]
const HEAP_COMPACT_MIN_LEN: usize = 64;

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct HeapEntry {
    deadline: Instant,
    id: u64,
}

#[cfg(windows)]
struct TimerEntry {
    waker: Waker,
}

#[cfg(windows)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WaitState {
    Awake,
    Idle,
    Timed(Instant),
}

#[cfg(windows)]
enum LastWait {
    None,
    Completed {
        outcome: WaitOutcome,
        timed_target: Option<Instant>,
    },
}

/// Computes the effective timestamp used to drain expired timers after a wait.
///
/// Only when the kernel wait genuinely returned `WaitOutcome::TimedOut` do we
/// clamp `now` up to `timed_target`: a high-resolution waitable timer can fire
/// a few microseconds before QPC `Instant::now()` reaches `timed_target`, and
/// without clamping the worker would re-arm a second wait and add 0.5-1 ms of
/// jitter. On `Woken` or `Failed`, `now` is used verbatim so earlier-deadline
/// preemptions never fire future timers prematurely.
#[cfg(windows)]
fn effective_now_after_wait(
    now: Instant,
    outcome: WaitOutcome,
    timed_target: Option<Instant>,
) -> Instant {
    match (outcome, timed_target) {
        (WaitOutcome::TimedOut, Some(target)) => now.max(target),
        _ => now,
    }
}

#[cfg(windows)]
struct DriverState {
    next_id: u64,
    entries: HashMap<u64, TimerEntry>,
    heap: BinaryHeap<Reverse<HeapEntry>>,
    wait_state: WaitState,
    degraded: bool,
    shutdown: bool,
    #[cfg(test)]
    wait_entries: usize,
    #[cfg(test)]
    idle_wait_entries: usize,
    #[cfg(test)]
    timed_wait_entries: usize,
    #[cfg(test)]
    worker_wakeups: usize,
    #[cfg(test)]
    fired_order: Vec<u64>,
}

#[cfg(windows)]
impl DriverState {
    fn new() -> Self {
        Self {
            next_id: 1,
            entries: HashMap::new(),
            heap: BinaryHeap::new(),
            wait_state: WaitState::Awake,
            degraded: false,
            shutdown: false,
            #[cfg(test)]
            wait_entries: 0,
            #[cfg(test)]
            idle_wait_entries: 0,
            #[cfg(test)]
            timed_wait_entries: 0,
            #[cfg(test)]
            worker_wakeups: 0,
            #[cfg(test)]
            fired_order: Vec::new(),
        }
    }

    /// Removes dead/cancelled tombstones from the head of the min-heap so they
    /// never block idle parking or arm a kernel timer for a cancelled entry.
    fn strip_stale_head(&mut self) {
        while let Some(&Reverse(head)) = self.heap.peek() {
            if self.entries.contains_key(&head.id) {
                break;
            }
            self.heap.pop();
        }
    }

    fn peek_live_deadline(&mut self) -> Option<Instant> {
        self.strip_stale_head();
        self.heap.peek().map(|Reverse(head)| head.deadline)
    }

    fn drain_expired(&mut self, effective_now: Instant, out_wakers: &mut Vec<Waker>) {
        while let Some(&Reverse(head)) = self.heap.peek() {
            if head.deadline > effective_now {
                break;
            }
            self.heap.pop();
            if let Some(entry) = self.entries.remove(&head.id) {
                #[cfg(test)]
                self.fired_order.push(head.id);
                out_wakers.push(entry.waker);
            }
        }
    }

    fn compact_heap_if_needed(&mut self) {
        if self.heap.len() >= HEAP_COMPACT_MIN_LEN
            && self.heap.len() > self.entries.len().saturating_mul(2)
        {
            let entries = &self.entries;
            self.heap
                .retain(|Reverse(entry)| entries.contains_key(&entry.id));
        }
    }
}

#[cfg(windows)]
struct DriverShared {
    state: Mutex<DriverState>,
    waiter: WinCoalesceWaiter,
    /// Fallback condition variable used strictly when `WinCoalesceWaiter`
    /// reports an OS wait/reset failure (`state.degraded == true`), preventing
    /// any busy-spin loop.
    degraded_cv: Condvar,
    #[cfg(test)]
    test_sync_cv: Condvar,
}

#[cfg(windows)]
impl DriverShared {
    #[cfg(test)]
    fn record_wait_entry(&self, st: &mut DriverState, idle: bool) {
        st.wait_entries += 1;
        if idle {
            st.idle_wait_entries += 1;
        } else {
            st.timed_wait_entries += 1;
        }
        self.test_sync_cv.notify_all();
    }

    fn maybe_wake_for_deadline(&self, st: &mut DriverState, deadline: Instant) {
        let should_wake = match st.wait_state {
            WaitState::Awake => false,
            WaitState::Idle => true,
            WaitState::Timed(armed_deadline) => deadline < armed_deadline,
        };
        if should_wake {
            st.wait_state = WaitState::Awake;
            if st.degraded {
                self.degraded_cv.notify_one();
            } else {
                self.waiter.signal_wake();
            }
        }
    }

    /// Registers a new timer deadline and waker. Returns `None` if the timer
    /// is already due or the driver has shut down (caller should transition
    /// immediately to `Fired`).
    fn register(&self, deadline: Instant, waker: &Waker) -> Option<u64> {
        let mut st = self.state.lock();
        if st.shutdown || Instant::now() >= deadline {
            return None;
        }
        let id = st.next_id;
        st.next_id = st.next_id.wrapping_add(1);
        st.entries.insert(
            id,
            TimerEntry {
                waker: waker.clone(),
            },
        );
        st.heap.push(Reverse(HeapEntry { deadline, id }));
        self.maybe_wake_for_deadline(&mut st, deadline);
        Some(id)
    }

    /// Polls an already-registered timer `id`. Returns `true` when the timer
    /// has fired (absent from `entries`), reached its deadline, or the driver
    /// is shutting down. Any removed or replaced `Waker` is dropped strictly
    /// outside `state.lock()` to prevent re-entrant mutex self-deadlock.
    fn poll_registered(&self, id: u64, deadline: Instant, waker: &Waker) -> bool {
        let mut dropped_waker: Option<Waker> = None;
        let ready = {
            let mut st = self.state.lock();
            if st.shutdown || Instant::now() >= deadline {
                if let Some(entry) = st.entries.remove(&id) {
                    dropped_waker = Some(entry.waker);
                    st.compact_heap_if_needed();
                }
                true
            } else if let Some(entry) = st.entries.get_mut(&id) {
                if !entry.waker.will_wake(waker) {
                    dropped_waker = Some(std::mem::replace(&mut entry.waker, waker.clone()));
                }
                false
            } else {
                // Presence-in-map = armed, absence = already fired by worker
                // (even if QPC Instant::now() trails `deadline` by a few us).
                true
            }
        };
        drop(dropped_waker);
        ready
    }

    /// Removes a registered timer entry if still armed and compacts stale heap
    /// tombstones when needed. Drops the removed `Waker` strictly outside
    /// `state.lock()`.
    fn unregister(&self, id: u64) {
        let removed_waker = {
            let mut st = self.state.lock();
            let waker = st.entries.remove(&id).map(|entry| entry.waker);
            if waker.is_some() {
                st.compact_heap_if_needed();
            }
            waker
        };
        drop(removed_waker);
    }
}

#[cfg(windows)]
fn worker_loop(shared: Arc<DriverShared>) {
    let mut expired_wakers: Vec<Waker> = Vec::new();
    let mut last_wait = LastWait::None;

    loop {
        let mut st = shared.state.lock();
        st.wait_state = WaitState::Awake;

        let mut effective_now = Instant::now();
        if let LastWait::Completed {
            outcome,
            timed_target,
        } = std::mem::replace(&mut last_wait, LastWait::None)
        {
            #[cfg(test)]
            {
                st.worker_wakeups += 1;
                shared.test_sync_cv.notify_all();
            }
            if outcome == WaitOutcome::Failed {
                st.degraded = true;
            }
            effective_now = effective_now_after_wait(effective_now, outcome, timed_target);
        }

        if st.shutdown {
            // Move all remaining wakers out of the lock scope before dropping
            // them so any re-entrant Drop handler cannot deadlock on `state`.
            let remaining: Vec<Waker> = st.entries.drain().map(|(_, entry)| entry.waker).collect();
            st.heap.clear();
            drop(st);
            drop(remaining);
            break;
        }

        // Step (a): Drain all expired timers using `effective_now`.
        st.drain_expired(effective_now, &mut expired_wakers);

        if !expired_wakers.is_empty() {
            // Step (b): Unlock and wake expired tasks, then loop to re-inspect
            // fresh state before stripping stale heads or computing a new wait.
            drop(st);
            for waker in expired_wakers.drain(..) {
                waker.wake();
            }
            continue;
        }

        // Step (c): Nothing is expired right now. Strip stale heap heads before
        // deciding between zero-wakeup idle parking and a timed wait.
        let next_deadline = st.peek_live_deadline();

        if st.degraded {
            match next_deadline {
                None => {
                    st.wait_state = WaitState::Idle;
                    #[cfg(test)]
                    shared.record_wait_entry(&mut st, true);
                    shared.degraded_cv.wait(&mut st);
                    last_wait = LastWait::Completed {
                        outcome: WaitOutcome::Woken,
                        timed_target: None,
                    };
                }
                Some(target) => {
                    let Some(remaining) = target.checked_duration_since(Instant::now()) else {
                        continue;
                    };
                    if remaining.is_zero() {
                        continue;
                    }
                    st.wait_state = WaitState::Timed(target);
                    #[cfg(test)]
                    shared.record_wait_entry(&mut st, false);
                    let wait_res = shared.degraded_cv.wait_until(&mut st, target);
                    last_wait = LastWait::Completed {
                        outcome: if wait_res.timed_out() {
                            WaitOutcome::TimedOut
                        } else {
                            WaitOutcome::Woken
                        },
                        timed_target: Some(target),
                    };
                }
            }
            continue;
        }

        match next_deadline {
            None => {
                if !shared.waiter.reset_wake() {
                    st.degraded = true;
                    continue;
                }
                st.wait_state = WaitState::Idle;
                #[cfg(test)]
                shared.record_wait_entry(&mut st, true);
                drop(st);

                let outcome = shared.waiter.wait_wake_only();
                last_wait = LastWait::Completed {
                    outcome,
                    timed_target: None,
                };
            }
            Some(target) => {
                let Some(remaining) = target.checked_duration_since(Instant::now()) else {
                    continue;
                };
                if remaining.is_zero() {
                    continue;
                }
                if !shared.waiter.reset_wake() {
                    st.degraded = true;
                    continue;
                }
                st.wait_state = WaitState::Timed(target);
                #[cfg(test)]
                shared.record_wait_entry(&mut st, false);
                drop(st);

                let outcome = shared.waiter.wait_for(remaining);
                last_wait = LastWait::Completed {
                    outcome,
                    timed_target: Some(target),
                };
            }
        }
    }
}

/// Owns the dedicated high-resolution timer worker thread and shuts it down
/// cleanly on `Drop` (separated from `DriverShared` to avoid an `Arc` cycle).
#[cfg(windows)]
struct PreciseTimerDriver {
    shared: Arc<DriverShared>,
    worker: Option<std::thread::JoinHandle<()>>,
}

#[cfg(windows)]
impl PreciseTimerDriver {
    fn new() -> Option<Self> {
        let waiter = WinCoalesceWaiter::new()?;
        let shared = Arc::new(DriverShared {
            state: Mutex::new(DriverState::new()),
            waiter,
            degraded_cv: Condvar::new(),
            #[cfg(test)]
            test_sync_cv: Condvar::new(),
        });
        let worker_shared = Arc::clone(&shared);
        let worker = std::thread::Builder::new()
            .name("zterm-precise-timer".to_string())
            .spawn(move || worker_loop(worker_shared))
            .ok()?;
        Some(Self {
            shared,
            worker: Some(worker),
        })
    }

    fn shared(&self) -> Arc<DriverShared> {
        Arc::clone(&self.shared)
    }

    #[cfg(test)]
    fn wait_for_counter(&self, label: &str, expected: usize, read: impl Fn(&DriverState) -> usize) {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut st = self.shared.state.lock();
        while read(&st) < expected {
            if self
                .shared
                .test_sync_cv
                .wait_until(&mut st, deadline)
                .timed_out()
                && read(&st) < expected
            {
                panic!(
                    "timed out waiting for {label} >= {expected} (got {}; wait_entries={}, timed_wait_entries={}, idle_wait_entries={}, live_entries={}, wait_state={:?})",
                    read(&st),
                    st.wait_entries,
                    st.timed_wait_entries,
                    st.idle_wait_entries,
                    st.entries.len(),
                    st.wait_state,
                );
            }
        }
    }

    #[cfg(test)]
    fn wait_for_wait_entries(&self, expected: usize) {
        self.wait_for_counter("wait_entries", expected, |st| st.wait_entries);
    }

    #[cfg(test)]
    fn wait_for_timed_wait_entries(&self, expected: usize) {
        self.wait_for_counter("timed_wait_entries", expected, |st| st.timed_wait_entries);
    }

    #[cfg(test)]
    fn wait_for_idle_wait_entries(&self, expected: usize) {
        self.wait_for_counter("idle_wait_entries", expected, |st| st.idle_wait_entries);
    }

    #[cfg(test)]
    fn live_entries(&self) -> usize {
        self.shared.state.lock().entries.len()
    }

    #[cfg(test)]
    fn heap_len(&self) -> usize {
        self.shared.state.lock().heap.len()
    }

    #[cfg(test)]
    fn worker_wakeups(&self) -> usize {
        self.shared.state.lock().worker_wakeups
    }

    #[cfg(test)]
    fn fired_order(&self) -> Vec<u64> {
        self.shared.state.lock().fired_order.clone()
    }
}

#[cfg(windows)]
impl Drop for PreciseTimerDriver {
    fn drop(&mut self) {
        {
            let mut st = self.shared.state.lock();
            st.shutdown = true;
            st.wait_state = WaitState::Awake;
            self.shared.waiter.signal_wake();
            self.shared.degraded_cv.notify_all();
        }
        if let Some(handle) = self.worker.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(windows)]
static GLOBAL_DRIVER: OnceLock<Option<PreciseTimerDriver>> = OnceLock::new();

#[cfg(windows)]
fn global_driver_shared() -> Option<Arc<DriverShared>> {
    GLOBAL_DRIVER
        .get_or_init(PreciseTimerDriver::new)
        .as_ref()
        .map(PreciseTimerDriver::shared)
}

#[cfg(windows)]
enum DriverSleepState {
    Disarmed,
    Armed {
        deadline: Instant,
        registered_id: Option<u64>,
    },
    Fired,
}

#[cfg(windows)]
enum DriverPoll {
    Ready,
    Pending,
    SwitchToFallback(Instant),
}

/// Cross-platform fallback backed by `tokio::time::Sleep`, used on non-Windows
/// platforms or if the Windows high-resolution driver fails to initialize.
enum FallbackState {
    Disarmed {
        sleep: Option<Pin<Box<tokio::time::Sleep>>>,
    },
    Armed {
        deadline: Instant,
        sleep: Option<Pin<Box<tokio::time::Sleep>>>,
    },
    Fired {
        sleep: Option<Pin<Box<tokio::time::Sleep>>>,
    },
}

impl FallbackState {
    fn new_disarmed() -> Self {
        Self::Disarmed { sleep: None }
    }

    fn reset(&mut self, deadline: Instant) {
        // Reuse an already-deregistered boxed Sleep from Disarmed/Fired to avoid
        // re-boxing on steady-state flushes. Drop an actively Armed Sleep so its
        // prior Waker is released immediately (never synchronously woken by a
        // past reset), preserving strict parity with the Windows driver backend.
        let mut reused = match std::mem::replace(self, Self::new_disarmed()) {
            Self::Disarmed { sleep } | Self::Fired { sleep } => sleep,
            Self::Armed { .. } => None,
        };
        if let Some(sleep) = reused.as_mut() {
            sleep
                .as_mut()
                .reset(tokio::time::Instant::from_std(deadline));
        }
        *self = Self::Armed {
            deadline,
            sleep: reused,
        };
    }

    fn cancel(&mut self) {
        // Keep an already-deregistered boxed Sleep across Fired/Disarmed ->
        // Disarmed (e.g. flush_ssh_outbox after timer fire) so steady-state
        // flushes avoid re-boxing, while dropping an Armed Sleep to immediately
        // deregister from Tokio's timer wheel and release its stored Waker.
        let reused = match std::mem::replace(self, Self::new_disarmed()) {
            Self::Disarmed { sleep } | Self::Fired { sleep } => sleep,
            Self::Armed { .. } => None,
        };
        *self = Self::Disarmed { sleep: reused };
    }

    fn poll(&mut self, cx: &mut Context<'_>) -> Poll<()> {
        match self {
            Self::Disarmed { .. } => Poll::Pending,
            Self::Fired { .. } => Poll::Ready(()),
            Self::Armed { deadline, sleep } => {
                if sleep.is_none() && Instant::now() >= *deadline {
                    *self = Self::Fired { sleep: None };
                    return Poll::Ready(());
                }
                let inner = sleep.get_or_insert_with(|| {
                    Box::pin(tokio::time::sleep_until(tokio::time::Instant::from_std(
                        *deadline,
                    )))
                });
                match inner.as_mut().poll(cx) {
                    Poll::Ready(()) => {
                        let reused = sleep.take();
                        *self = Self::Fired { sleep: reused };
                        Poll::Ready(())
                    }
                    Poll::Pending => Poll::Pending,
                }
            }
        }
    }
}

enum SleepBackend {
    #[cfg(windows)]
    Driver {
        shared: Option<Arc<DriverShared>>,
        state: DriverSleepState,
    },
    Fallback(FallbackState),
}

/// Reusable, `Unpin` async sleep future backed by the shared Windows
/// high-resolution waitable-timer driver (or `tokio::time::Sleep` on
/// non-Windows / driver-init fallback).
///
/// Semantics match `tokio::time::Sleep` inside `tokio::select!` guards:
/// - `new_disarmed()` starts disarmed without initializing any background
///   thread or Tokio timer handle.
/// - `reset(deadline)` lazily arms a new `std::time::Instant` deadline
///   (registering with the driver only on the first `poll()`).
/// - Once a deadline fires, the future stays sticky `Poll::Ready(())` until
///   the next `reset()` or `cancel()`.
/// - `cancel()` and `Drop` immediately unregister any armed deadline so no
///   spurious task wakeups occur.
pub(crate) struct PreciseSleep {
    backend: SleepBackend,
}

impl PreciseSleep {
    /// Creates a disarmed sleep without spawning the timer driver thread or
    /// requiring an active Tokio runtime.
    pub(crate) fn new_disarmed() -> Self {
        #[cfg(windows)]
        {
            Self {
                backend: SleepBackend::Driver {
                    shared: None,
                    state: DriverSleepState::Disarmed,
                },
            }
        }
        #[cfg(not(windows))]
        {
            Self {
                backend: SleepBackend::Fallback(FallbackState::new_disarmed()),
            }
        }
    }

    #[cfg(all(windows, test))]
    fn with_driver(driver: &PreciseTimerDriver) -> Self {
        Self {
            backend: SleepBackend::Driver {
                shared: Some(driver.shared()),
                state: DriverSleepState::Disarmed,
            },
        }
    }

    #[cfg(test)]
    fn new_fallback() -> Self {
        Self {
            backend: SleepBackend::Fallback(FallbackState::new_disarmed()),
        }
    }

    #[cfg(windows)]
    fn unregister_if_armed(shared: &Option<Arc<DriverShared>>, state: &DriverSleepState) {
        if let DriverSleepState::Armed {
            registered_id: Some(id),
            ..
        } = *state
        {
            if let Some(drv) = shared.as_ref() {
                drv.unregister(id);
            }
        }
    }

    /// Arms (or re-arms) the sleep for `deadline`, cancelling any previously
    /// registered deadline first.
    pub(crate) fn reset(&mut self, deadline: Instant) {
        match &mut self.backend {
            #[cfg(windows)]
            SleepBackend::Driver { shared, state } => {
                Self::unregister_if_armed(shared, state);
                *state = DriverSleepState::Armed {
                    deadline,
                    registered_id: None,
                };
            }
            SleepBackend::Fallback(fallback) => fallback.reset(deadline),
        }
    }

    /// Disarms the sleep and removes any pending driver registration so the
    /// old deadline will not spuriously wake the task.
    pub(crate) fn cancel(&mut self) {
        match &mut self.backend {
            #[cfg(windows)]
            SleepBackend::Driver { shared, state } => {
                Self::unregister_if_armed(shared, state);
                *state = DriverSleepState::Disarmed;
            }
            SleepBackend::Fallback(fallback) => fallback.cancel(),
        }
    }

    #[cfg(windows)]
    fn poll_driver(
        shared: &mut Option<Arc<DriverShared>>,
        state: &mut DriverSleepState,
        cx: &mut Context<'_>,
    ) -> DriverPoll {
        match state {
            DriverSleepState::Disarmed => DriverPoll::Pending,
            DriverSleepState::Fired => DriverPoll::Ready,
            DriverSleepState::Armed {
                deadline,
                registered_id,
            } => {
                let target = *deadline;
                match *registered_id {
                    None => {
                        if Instant::now() >= target {
                            *state = DriverSleepState::Fired;
                            return DriverPoll::Ready;
                        }
                        let drv = match shared.as_ref() {
                            Some(existing) => existing,
                            None => match global_driver_shared() {
                                Some(global) => shared.insert(global),
                                None => return DriverPoll::SwitchToFallback(target),
                            },
                        };
                        match drv.register(target, cx.waker()) {
                            Some(id) => {
                                *registered_id = Some(id);
                                DriverPoll::Pending
                            }
                            None => {
                                *state = DriverSleepState::Fired;
                                DriverPoll::Ready
                            }
                        }
                    }
                    Some(id) => {
                        let ready = match shared.as_ref() {
                            Some(drv) => drv.poll_registered(id, target, cx.waker()),
                            None => true,
                        };
                        if ready {
                            *state = DriverSleepState::Fired;
                            DriverPoll::Ready
                        } else {
                            DriverPoll::Pending
                        }
                    }
                }
            }
        }
    }
}

impl Future for PreciseSleep {
    type Output = ();

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        let this = self.get_mut();
        match &mut this.backend {
            #[cfg(windows)]
            SleepBackend::Driver { shared, state } => match Self::poll_driver(shared, state, cx) {
                DriverPoll::Ready => Poll::Ready(()),
                DriverPoll::Pending => Poll::Pending,
                DriverPoll::SwitchToFallback(deadline) => {
                    let mut fallback = FallbackState::Armed {
                        deadline,
                        sleep: None,
                    };
                    let outcome = fallback.poll(cx);
                    this.backend = SleepBackend::Fallback(fallback);
                    outcome
                }
            },
            SleepBackend::Fallback(fallback) => fallback.poll(cx),
        }
    }
}

impl Drop for PreciseSleep {
    fn drop(&mut self) {
        self.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::task::{Wake, Waker};

    struct CountingWaker {
        wakes: AtomicUsize,
        notify: tokio::sync::Notify,
    }

    impl CountingWaker {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                wakes: AtomicUsize::new(0),
                notify: tokio::sync::Notify::new(),
            })
        }

        fn count(&self) -> usize {
            self.wakes.load(Ordering::SeqCst)
        }
    }

    impl Wake for CountingWaker {
        fn wake(self: Arc<Self>) {
            self.wakes.fetch_add(1, Ordering::SeqCst);
            self.notify.notify_one();
        }

        fn wake_by_ref(self: &Arc<Self>) {
            self.wakes.fetch_add(1, Ordering::SeqCst);
            self.notify.notify_one();
        }
    }

    fn poll_once(sleep: &mut PreciseSleep, waker: &Waker) -> Poll<()> {
        let mut cx = Context::from_waker(waker);
        Pin::new(sleep).poll(&mut cx)
    }

    #[test]
    fn precise_sleep_is_unpin_and_send() {
        fn assert_traits<T: Unpin + Send + Sync>() {}
        assert_traits::<PreciseSleep>();
    }

    #[test]
    fn new_disarmed_works_outside_tokio_runtime() {
        let counter = CountingWaker::new();
        let waker = Waker::from(Arc::clone(&counter));

        let mut sleep = PreciseSleep::new_disarmed();
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Pending);

        // Past/zero deadline fires immediately without touching Tokio or the driver.
        sleep.reset(Instant::now());
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Ready(()));
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Ready(()));

        let mut fallback = PreciseSleep::new_fallback();
        assert_eq!(poll_once(&mut fallback, &waker), Poll::Pending);
        fallback.reset(Instant::now());
        assert_eq!(poll_once(&mut fallback, &waker), Poll::Ready(()));
        assert_eq!(counter.count(), 0);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn earlier_deadline_preempts_active_wait_for() {
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");
        driver.wait_for_idle_wait_entries(1);
        let counter = CountingWaker::new();
        let waker = Waker::from(Arc::clone(&counter));

        let mut long_sleep = PreciseSleep::with_driver(&driver);
        long_sleep.reset(Instant::now() + Duration::from_millis(500));
        assert_eq!(poll_once(&mut long_sleep, &waker), Poll::Pending);

        // Deterministically synchronize that the worker has entered wait_for(500ms).
        driver.wait_for_wait_entries(2);
        driver.wait_for_timed_wait_entries(1);
        std::thread::sleep(Duration::from_millis(5));

        let mut short_sleep = PreciseSleep::with_driver(&driver);
        short_sleep.reset(Instant::now() + Duration::from_millis(5));
        let t0 = Instant::now();
        (&mut short_sleep).await;
        let elapsed = t0.elapsed();

        assert!(
            elapsed < Duration::from_millis(200),
            "5ms timer must preempt active 500ms wait_for (elapsed={elapsed:?})"
        );
        assert_eq!(
            poll_once(&mut long_sleep, &waker),
            Poll::Pending,
            "500ms timer must still be pending after 5ms preemption"
        );
        assert_eq!(counter.count(), 0);

        long_sleep.cancel();
        assert_eq!(driver.live_entries(), 0);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn reset_earlier_to_later_cancels_old_deadline_and_fires_at_new_deadline() {
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");
        // Wait for the worker thread to start and park before arming so thread
        // startup latency on loaded CI runners cannot expire the first timer.
        driver.wait_for_idle_wait_entries(1);
        let counter = CountingWaker::new();
        let waker = Waker::from(Arc::clone(&counter));

        let mut sleep = PreciseSleep::with_driver(&driver);
        sleep.reset(Instant::now() + Duration::from_millis(80));
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Pending);
        driver.wait_for_timed_wait_entries(1);

        let t0 = Instant::now();
        sleep.reset(t0 + Duration::from_millis(260));
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Pending);

        // Past the original 80ms deadline with ample CI margin before 260ms:
        // must not have woken or fired.
        tokio::time::sleep(Duration::from_millis(110)).await;
        assert_eq!(
            counter.count(),
            0,
            "old 80ms deadline must not wake after reset to 260ms"
        );
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Pending);

        (&mut sleep).await;
        let elapsed = t0.elapsed();
        assert!(
            elapsed >= Duration::from_millis(220),
            "later deadline must fire near 260ms, not 80ms (elapsed={elapsed:?})"
        );
        assert_eq!(driver.live_entries(), 0);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn reset_later_to_earlier_preempts_worker() {
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");
        driver.wait_for_idle_wait_entries(1);
        let counter = CountingWaker::new();
        let waker = Waker::from(Arc::clone(&counter));

        let mut sleep = PreciseSleep::with_driver(&driver);
        sleep.reset(Instant::now() + Duration::from_millis(500));
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Pending);
        driver.wait_for_timed_wait_entries(1);
        std::thread::sleep(Duration::from_millis(5));

        let t0 = Instant::now();
        sleep.reset(t0 + Duration::from_millis(5));
        (&mut sleep).await;
        let elapsed = t0.elapsed();

        assert!(
            elapsed < Duration::from_millis(200),
            "resetting 500ms -> 5ms must preempt worker immediately (elapsed={elapsed:?})"
        );
        assert_eq!(driver.live_entries(), 0);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn reset_post_fire_rearm_and_past_or_zero_deadlines() {
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");
        let counter = CountingWaker::new();
        let waker = Waker::from(Arc::clone(&counter));

        let mut sleep = PreciseSleep::with_driver(&driver);
        sleep.reset(Instant::now() + Duration::from_millis(5));
        (&mut sleep).await;
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Ready(()));

        // Post-fire re-arm must transition back to Pending and wait out new delay.
        let t0 = Instant::now();
        sleep.reset(t0 + Duration::from_millis(20));
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Pending);
        (&mut sleep).await;
        assert!(
            t0.elapsed() >= Duration::from_millis(14),
            "post-fire re-arm must wait for the new deadline"
        );
        assert_eq!(driver.live_entries(), 0);

        // Resetting an actively armed 500ms sleep to past/zero unregisters old entry
        // and resolves immediately on first poll.
        sleep.reset(Instant::now() + Duration::from_millis(500));
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Pending);
        assert_eq!(driver.live_entries(), 1);

        let now = Instant::now();
        sleep.reset(now);
        assert_eq!(driver.live_entries(), 0);
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Ready(()));
        assert_eq!(driver.live_entries(), 0);

        if let Some(past) = Instant::now().checked_sub(Duration::from_millis(10)) {
            sleep.reset(past);
            assert_eq!(poll_once(&mut sleep, &waker), Poll::Ready(()));
            assert_eq!(driver.live_entries(), 0);
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn drop_and_cancel_unregister_immediately_with_zero_spurious_wakes() {
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");

        // Case 1: Drop
        let drop_counter = CountingWaker::new();
        let drop_waker = Waker::from(Arc::clone(&drop_counter));
        {
            let mut sleep = PreciseSleep::with_driver(&driver);
            sleep.reset(Instant::now() + Duration::from_millis(20));
            assert_eq!(poll_once(&mut sleep, &drop_waker), Poll::Pending);
            assert_eq!(driver.live_entries(), 1);
        }
        assert_eq!(driver.live_entries(), 0, "Drop must unregister immediately");

        // Case 2: cancel()
        let cancel_counter = CountingWaker::new();
        let cancel_waker = Waker::from(Arc::clone(&cancel_counter));
        let mut sleep = PreciseSleep::with_driver(&driver);
        sleep.reset(Instant::now() + Duration::from_millis(20));
        assert_eq!(poll_once(&mut sleep, &cancel_waker), Poll::Pending);
        assert_eq!(driver.live_entries(), 1);

        sleep.cancel();
        assert_eq!(
            driver.live_entries(),
            0,
            "cancel() must unregister immediately"
        );
        assert_eq!(poll_once(&mut sleep, &cancel_waker), Poll::Pending);
        assert_eq!(driver.live_entries(), 0);

        tokio::time::sleep(Duration::from_millis(55)).await;
        assert_eq!(
            drop_counter.count(),
            0,
            "dropped sleep must never spuriously wake its Waker"
        );
        assert_eq!(
            cancel_counter.count(),
            0,
            "cancelled sleep must never spuriously wake its Waker"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn sixty_four_timers_fire_in_deterministic_deadline_and_fifo_order() {
        struct RecordingWaker {
            tag: usize,
            log: Arc<Mutex<Vec<(usize, Instant)>>>,
            done: Arc<AtomicUsize>,
            notify: Arc<tokio::sync::Notify>,
            total: usize,
        }

        impl Wake for RecordingWaker {
            fn wake(self: Arc<Self>) {
                self.record();
            }

            fn wake_by_ref(self: &Arc<Self>) {
                self.record();
            }
        }

        impl RecordingWaker {
            fn record(&self) {
                self.log.lock().push((self.tag, Instant::now()));
                if self.done.fetch_add(1, Ordering::SeqCst) + 1 == self.total {
                    self.notify.notify_one();
                }
            }
        }

        const N: usize = 64;
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");
        driver.wait_for_idle_wait_entries(1);
        let base = Instant::now() + Duration::from_millis(120);

        // Fixed-seed deterministic LCG generating 56 varied offsets plus an 8-way
        // tie at offset 20ms to verify both deadline ordering and FIFO (id) ties.
        let mut seed: u64 = 0x5EED_0105_CAFE_BABEu64;
        let mut offsets_ms = Vec::with_capacity(N);
        for i in 0..N {
            if (16..24).contains(&i) {
                offsets_ms.push(20u64);
            } else {
                seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1);
                let ms = (seed >> 33) % 60;
                offsets_ms.push(ms);
            }
        }

        let log = Arc::new(Mutex::new(Vec::with_capacity(N)));
        let done = Arc::new(AtomicUsize::new(0));
        let notify = Arc::new(tokio::sync::Notify::new());

        let mut sleeps = Vec::with_capacity(N);
        let mut expected = Vec::with_capacity(N);
        for (tag, &offset_ms) in offsets_ms.iter().enumerate() {
            let deadline = base + Duration::from_millis(offset_ms);
            let mut sleep = PreciseSleep::with_driver(&driver);
            sleep.reset(deadline);
            let waker = Waker::from(Arc::new(RecordingWaker {
                tag,
                log: Arc::clone(&log),
                done: Arc::clone(&done),
                notify: Arc::clone(&notify),
                total: N,
            }));
            assert_eq!(
                poll_once(&mut sleep, &waker),
                Poll::Pending,
                "timer {tag} should register before base deadline"
            );
            let reg_id = match sleep.backend {
                SleepBackend::Driver {
                    state: DriverSleepState::Armed { registered_id, .. },
                    ..
                } => registered_id.expect("registered id"),
                _ => panic!("expected armed driver sleep"),
            };
            expected.push((deadline, reg_id, tag));
            sleeps.push(sleep);
        }
        assert_eq!(driver.live_entries(), N);

        tokio::time::timeout(Duration::from_secs(3), notify.notified())
            .await
            .expect("all 64 timers should fire within 3s");

        expected.sort_by_key(|&(deadline, reg_id, _)| (deadline, reg_id));
        let expected_ids: Vec<u64> = expected.iter().map(|&(_, id, _)| id).collect();
        let expected_tags: Vec<usize> = expected.iter().map(|&(_, _, tag)| tag).collect();

        assert_eq!(
            driver.fired_order(),
            expected_ids,
            "driver must drain timers in exact (deadline, id) order"
        );

        let recorded = log.lock().clone();
        let recorded_tags: Vec<usize> = recorded.iter().map(|&(tag, _)| tag).collect();
        assert_eq!(
            recorded_tags, expected_tags,
            "wakers must fire in exact (deadline, id) order including FIFO ties"
        );

        // Verify non-early firing within QPC tolerance (2ms).
        for &(tag, fired_at) in &recorded {
            let deadline = base + Duration::from_millis(offsets_ms[tag]);
            if let Some(early_by) = deadline.checked_duration_since(fired_at) {
                assert!(
                    early_by <= Duration::from_millis(2),
                    "timer {tag} fired too early by {early_by:?}"
                );
            }
        }

        // Every sleep now resolves immediately on poll and leaves 0 live entries.
        let noop = Waker::from(CountingWaker::new());
        for sleep in &mut sleeps {
            assert_eq!(poll_once(sleep, &noop), Poll::Ready(()));
        }
        assert_eq!(driver.live_entries(), 0);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_4ms_precision_avoids_15ms_tick_quantization() {
        let mut sleep = PreciseSleep::new_disarmed();

        // Warm up once so lazy thread creation and first-touch jitter are excluded.
        sleep.reset(Instant::now() + Duration::from_millis(4));
        (&mut sleep).await;

        let mut samples_ms = Vec::with_capacity(20);
        for i in 0..20usize {
            // Varied spacing avoids locking onto any single phase of the 15.6ms tick.
            let pause_ms = if i % 2 == 0 { 7 } else { 11 };
            sleep.reset(Instant::now() + Duration::from_millis(pause_ms));
            (&mut sleep).await;

            let t0 = Instant::now();
            sleep.reset(t0 + Duration::from_millis(4));
            (&mut sleep).await;
            samples_ms.push(t0.elapsed().as_secs_f64() * 1000.0);
        }

        samples_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let p25_ms = samples_ms[samples_ms.len() / 4];
        let median_ms = samples_ms[samples_ms.len() / 2];
        assert!(
            median_ms >= 2.5,
            "4ms PreciseSleep must not return instantaneously (median={median_ms:.2}ms, samples={samples_ms:?})"
        );
        assert!(
            p25_ms < 10.0 && median_ms < 12.0,
            "4ms PreciseSleep on Windows must avoid 15.6ms tick quantization (p25={p25_ms:.2}ms, median={median_ms:.2}ms, samples={samples_ms:?})"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn select_anti_spin_guarded_and_unguarded_sticky_ready() {
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");
        let (tx, mut rx) = tokio::sync::mpsc::channel::<u32>(8);
        let mut sleep = PreciseSleep::with_driver(&driver);
        sleep.reset(Instant::now() + Duration::from_millis(5));
        let mut armed = true;
        let mut fires = 0usize;
        let mut received = Vec::new();

        let producer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(25)).await;
            tx.send(1).await.unwrap();
            tokio::time::sleep(Duration::from_millis(20)).await;
            tx.send(2).await.unwrap();
        });

        loop {
            tokio::select! {
                _ = &mut sleep, if armed => {
                    armed = false;
                    fires += 1;
                }
                msg = rx.recv() => {
                    match msg {
                        Some(v) => received.push(v),
                        None => break,
                    }
                }
            }
        }
        producer.await.unwrap();
        assert_eq!(
            fires, 1,
            "guarded select! must fire exactly once (issue #15)"
        );
        assert_eq!(received, vec![1, 2]);

        // Unguarded repeated poll() after firing must remain sticky Poll::Ready(()).
        let counter = CountingWaker::new();
        let waker = Waker::from(Arc::clone(&counter));
        for _ in 0..5 {
            assert_eq!(poll_once(&mut sleep, &waker), Poll::Ready(()));
        }
        assert_eq!(driver.live_entries(), 0);
        assert_eq!(counter.count(), 0);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn idle_worker_parks_with_zero_spurious_wakeups_and_strips_cancelled_heads() {
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");

        // Fresh idle driver must park immediately in wait_wake_only() with 0 wakeups.
        driver.wait_for_idle_wait_entries(1);
        let wakes_idle_1 = driver.worker_wakeups();
        tokio::time::sleep(Duration::from_millis(55)).await;
        assert_eq!(
            driver.worker_wakeups(),
            wakes_idle_1,
            "idle worker must have zero spurious wakeups"
        );

        // Register a 500ms timer and wait until the worker is parked inside
        // wait_for(500ms), then cancel it (cancel() does not wake the worker,
        // keeping idle_wait_entries at 1) and run a 5ms timer. After the 5ms
        // timer fires, strip_stale_head() must discard the cancelled 500ms
        // tombstone so the worker returns to wait_wake_only() immediately.
        let mut short_sleep = PreciseSleep::with_driver(&driver);
        let mut cancelled_sleep = PreciseSleep::with_driver(&driver);
        let noop = Waker::from(CountingWaker::new());
        cancelled_sleep.reset(Instant::now() + Duration::from_millis(500));
        assert_eq!(poll_once(&mut cancelled_sleep, &noop), Poll::Pending);
        driver.wait_for_timed_wait_entries(1);

        cancelled_sleep.cancel();
        short_sleep.reset(Instant::now() + Duration::from_millis(5));
        (&mut short_sleep).await;

        driver.wait_for_idle_wait_entries(2);
        assert_eq!(driver.live_entries(), 0);
        let wakes_idle_2 = driver.worker_wakeups();
        tokio::time::sleep(Duration::from_millis(55)).await;
        assert_eq!(
            driver.worker_wakeups(),
            wakes_idle_2,
            "worker must stay parked with zero wakeups after stripping cancelled head"
        );
    }

    #[cfg(windows)]
    #[test]
    fn stale_heap_compacts_bounded_after_thousand_register_cancel_cycles() {
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");
        let noop = Waker::from(CountingWaker::new());
        let far_future = Instant::now() + Duration::from_secs(60);

        // Interleaved register + cancel (1,000 cycles).
        for _ in 0..1_000 {
            let mut sleep = PreciseSleep::with_driver(&driver);
            sleep.reset(far_future);
            assert_eq!(poll_once(&mut sleep, &noop), Poll::Pending);
            sleep.cancel();
        }
        assert_eq!(driver.live_entries(), 0);
        assert!(
            driver.heap_len() <= HEAP_COMPACT_MIN_LEN,
            "heap must stay bounded after interleaved cancellations (len={})",
            driver.heap_len()
        );

        // Batch register 1,000 timers, then cancel all 1,000.
        let mut batch: Vec<PreciseSleep> = (0..1_000)
            .map(|_| {
                let mut sleep = PreciseSleep::with_driver(&driver);
                sleep.reset(far_future);
                assert_eq!(poll_once(&mut sleep, &noop), Poll::Pending);
                sleep
            })
            .collect();
        assert_eq!(driver.live_entries(), 1_000);
        for sleep in &mut batch {
            sleep.cancel();
        }
        assert_eq!(driver.live_entries(), 0);
        assert!(
            driver.heap_len() <= HEAP_COMPACT_MIN_LEN,
            "heap must stay bounded after batch cancellations (len={})",
            driver.heap_len()
        );
    }

    #[cfg(windows)]
    #[test]
    fn qpc_early_fire_effective_now_and_map_absence_ready() {
        let now = Instant::now();
        let target = now + Duration::from_micros(250);

        // TimedOut clamps now up to target when QPC trails by microseconds.
        assert_eq!(
            effective_now_after_wait(now, WaitOutcome::TimedOut, Some(target)),
            target
        );
        // TimedOut preserves now when QPC is already past target.
        let after = target + Duration::from_micros(250);
        assert_eq!(
            effective_now_after_wait(after, WaitOutcome::TimedOut, Some(target)),
            after
        );
        // Woken and Failed must never advance effective_now to target.
        assert_eq!(
            effective_now_after_wait(now, WaitOutcome::Woken, Some(target)),
            now
        );
        assert_eq!(
            effective_now_after_wait(now, WaitOutcome::Failed, Some(target)),
            now
        );
        assert_eq!(
            effective_now_after_wait(now, WaitOutcome::TimedOut, None),
            now
        );

        // Presence-in-map = armed, absence = fired: simulate worker firing a
        // timer via effective_now = deadline while real QPC Instant::now() is
        // still far before deadline, then verify poll() returns Ready(()).
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");
        let counter = CountingWaker::new();
        let waker = Waker::from(Arc::clone(&counter));
        let deadline = Instant::now() + Duration::from_secs(60);

        let mut sleep = PreciseSleep::with_driver(&driver);
        sleep.reset(deadline);
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Pending);
        assert_eq!(driver.live_entries(), 1);

        let mut drained = Vec::new();
        driver
            .shared
            .state
            .lock()
            .drain_expired(deadline, &mut drained);
        assert_eq!(drained.len(), 1);
        assert_eq!(driver.live_entries(), 0);
        drop(drained);

        assert!(Instant::now() < deadline);
        assert_eq!(
            poll_once(&mut sleep, &waker),
            Poll::Ready(()),
            "poll() must treat map absence as Fired even if Instant::now() < deadline"
        );
        assert_eq!(poll_once(&mut sleep, &waker), Poll::Ready(()));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn waker_replacement_and_reentrant_waker_drop_never_deadlock() {
        struct ReentrantCancelWaker {
            sibling: Arc<Mutex<Option<PreciseSleep>>>,
            drops: Arc<AtomicUsize>,
        }

        // Cannot use Waker::noop(): Drop triggers sibling.cancel(), proving Waker is dropped outside the driver lock.
        #[allow(clippy::manual_noop_waker)]
        impl Wake for ReentrantCancelWaker {
            fn wake(self: Arc<Self>) {}
            fn wake_by_ref(self: &Arc<Self>) {}
        }

        impl Drop for ReentrantCancelWaker {
            fn drop(&mut self) {
                self.drops.fetch_add(1, Ordering::SeqCst);
                if let Some(mut sibling) = self.sibling.lock().take() {
                    // Re-enters `DriverShared::unregister` -> `state.lock()`.
                    // Would self-deadlock if Waker were ever dropped under lock.
                    sibling.cancel();
                }
            }
        }

        let driver = PreciseTimerDriver::new().expect("Windows timer driver");

        // Part A: Waker replacement when will_wake() is false.
        let waker_a_counter = CountingWaker::new();
        let waker_b_counter = CountingWaker::new();
        let waker_a = Waker::from(Arc::clone(&waker_a_counter));
        let waker_b = Waker::from(Arc::clone(&waker_b_counter));
        assert!(!waker_a.will_wake(&waker_b));

        let mut sleep = PreciseSleep::with_driver(&driver);
        sleep.reset(Instant::now() + Duration::from_millis(20));
        assert_eq!(poll_once(&mut sleep, &waker_a), Poll::Pending);
        let notified_b = waker_b_counter.notify.notified();
        assert_eq!(poll_once(&mut sleep, &waker_b), Poll::Pending);
        tokio::time::timeout(Duration::from_secs(2), notified_b)
            .await
            .expect("replacement waker should fire within 2s");
        assert_eq!(waker_a_counter.count(), 0, "replaced waker must not wake");
        assert_eq!(
            waker_b_counter.count(),
            1,
            "replacement waker must wake once"
        );
        assert_eq!(poll_once(&mut sleep, &waker_b), Poll::Ready(()));
        assert_eq!(driver.live_entries(), 0);

        // Part B: Re-entrant Waker::drop calling cancel() on a sibling sleep
        // across cancel(), Drop, poll() waker update, overdue poll(), and shutdown.
        let drops = Arc::new(AtomicUsize::new(0));
        let noop = Waker::from(CountingWaker::new());
        let far = Instant::now() + Duration::from_secs(60);

        let arm_sibling = |drv: &PreciseTimerDriver| -> Arc<Mutex<Option<PreciseSleep>>> {
            let mut sib = PreciseSleep::with_driver(drv);
            sib.reset(far);
            assert_eq!(poll_once(&mut sib, &noop), Poll::Pending);
            Arc::new(Mutex::new(Some(sib)))
        };

        // 1. cancel() drops Waker outside lock.
        {
            let sibling = arm_sibling(&driver);
            let mut primary = PreciseSleep::with_driver(&driver);
            primary.reset(far);
            let rw = Waker::from(Arc::new(ReentrantCancelWaker {
                sibling,
                drops: Arc::clone(&drops),
            }));
            assert_eq!(poll_once(&mut primary, &rw), Poll::Pending);
            drop(rw);
            assert_eq!(driver.live_entries(), 2);
            primary.cancel();
            assert_eq!(driver.live_entries(), 0);
            assert_eq!(drops.load(Ordering::SeqCst), 1);
        }

        // 2. Drop drops Waker outside lock.
        {
            let sibling = arm_sibling(&driver);
            let mut primary = PreciseSleep::with_driver(&driver);
            primary.reset(far);
            let rw = Waker::from(Arc::new(ReentrantCancelWaker {
                sibling,
                drops: Arc::clone(&drops),
            }));
            assert_eq!(poll_once(&mut primary, &rw), Poll::Pending);
            drop(rw);
            assert_eq!(driver.live_entries(), 2);
            drop(primary);
            assert_eq!(driver.live_entries(), 0);
            assert_eq!(drops.load(Ordering::SeqCst), 2);
        }

        // 3. poll() waker replacement drops old Waker outside lock.
        {
            let sibling = arm_sibling(&driver);
            let mut primary = PreciseSleep::with_driver(&driver);
            primary.reset(far);
            let rw = Waker::from(Arc::new(ReentrantCancelWaker {
                sibling,
                drops: Arc::clone(&drops),
            }));
            assert_eq!(poll_once(&mut primary, &rw), Poll::Pending);
            drop(rw);
            assert_eq!(driver.live_entries(), 2);
            assert_eq!(poll_once(&mut primary, &noop), Poll::Pending);
            assert_eq!(driver.live_entries(), 1);
            assert_eq!(drops.load(Ordering::SeqCst), 3);
            primary.cancel();
            assert_eq!(driver.live_entries(), 0);
        }

        // 4. poll() overdue-entry removal drops Waker outside lock.
        {
            let sibling = arm_sibling(&driver);
            let mut primary = PreciseSleep::with_driver(&driver);
            primary.reset(far);
            let rw = Waker::from(Arc::new(ReentrantCancelWaker {
                sibling,
                drops: Arc::clone(&drops),
            }));
            assert_eq!(poll_once(&mut primary, &rw), Poll::Pending);
            drop(rw);
            assert_eq!(driver.live_entries(), 2);

            // Rewind primary's local deadline into the past while its entry is
            // still armed in `entries` so poll_registered hits the overdue
            // removal branch and drops the Waker strictly outside state.lock().
            if let SleepBackend::Driver {
                state: DriverSleepState::Armed { deadline, .. },
                ..
            } = &mut primary.backend
            {
                *deadline = Instant::now();
            }
            assert_eq!(poll_once(&mut primary, &noop), Poll::Ready(()));
            assert_eq!(driver.live_entries(), 0);
            assert_eq!(drops.load(Ordering::SeqCst), 4);
        }

        // 5. Driver shutdown drops remaining Wakers outside lock.
        {
            let shutdown_driver = PreciseTimerDriver::new().expect("Windows timer driver");
            let sibling = arm_sibling(&shutdown_driver);
            let mut primary = PreciseSleep::with_driver(&shutdown_driver);
            primary.reset(far);
            let rw = Waker::from(Arc::new(ReentrantCancelWaker {
                sibling,
                drops: Arc::clone(&drops),
            }));
            assert_eq!(poll_once(&mut primary, &rw), Poll::Pending);
            drop(rw);
            assert_eq!(shutdown_driver.live_entries(), 2);

            // Drop the driver while primary & sibling are still armed; the worker
            // thread drains remaining wakers outside lock and cancels sibling cleanly.
            drop(shutdown_driver);
            assert_eq!(drops.load(Ordering::SeqCst), 5);
            assert_eq!(poll_once(&mut primary, &noop), Poll::Ready(()));
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn degraded_condvar_fallback_preempts_parks_idle_and_shuts_down() {
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");
        driver.wait_for_idle_wait_entries(1);

        // Force degraded mode and wake worker so it transitions to degraded_cv.
        {
            let mut st = driver.shared.state.lock();
            st.degraded = true;
            st.wait_state = WaitState::Awake;
            driver.shared.waiter.signal_wake();
        }
        driver.wait_for_idle_wait_entries(2);
        let wakes_idle = driver.worker_wakeups();
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(driver.worker_wakeups(), wakes_idle);

        // Preempt a 500ms degraded timed wait with a 10ms timer.
        let noop = Waker::from(CountingWaker::new());
        let mut long_sleep = PreciseSleep::with_driver(&driver);
        long_sleep.reset(Instant::now() + Duration::from_millis(500));
        assert_eq!(poll_once(&mut long_sleep, &noop), Poll::Pending);
        driver.wait_for_timed_wait_entries(1);
        std::thread::sleep(Duration::from_millis(5));

        let mut short_sleep = PreciseSleep::with_driver(&driver);
        short_sleep.reset(Instant::now() + Duration::from_millis(10));
        let t0 = Instant::now();
        (&mut short_sleep).await;
        assert!(
            t0.elapsed() < Duration::from_millis(200),
            "degraded condvar mode must still preempt 500ms waits"
        );
        long_sleep.cancel();
        assert_eq!(driver.live_entries(), 0);
    }

    #[cfg(windows)]
    #[test]
    fn driver_shutdown_resolves_existing_and_new_registrations_immediately() {
        let driver = PreciseTimerDriver::new().expect("Windows timer driver");
        let shared = driver.shared();
        let noop = Waker::from(CountingWaker::new());

        let mut armed_before = PreciseSleep::with_driver(&driver);
        armed_before.reset(Instant::now() + Duration::from_secs(60));
        assert_eq!(poll_once(&mut armed_before, &noop), Poll::Pending);

        drop(driver);
        assert_eq!(poll_once(&mut armed_before, &noop), Poll::Ready(()));

        let mut armed_after = PreciseSleep {
            backend: SleepBackend::Driver {
                shared: Some(shared),
                state: DriverSleepState::Disarmed,
            },
        };
        armed_after.reset(Instant::now() + Duration::from_secs(60));
        assert_eq!(poll_once(&mut armed_after, &noop), Poll::Ready(()));
    }

    #[tokio::test]
    async fn fallback_sleep_matches_precise_sleep_semantics() {
        let counter_a = CountingWaker::new();
        let waker_a = Waker::from(Arc::clone(&counter_a));
        let counter_b = CountingWaker::new();
        let waker_b = Waker::from(Arc::clone(&counter_b));

        // Disarmed returns Pending.
        let mut sleep = PreciseSleep::new_fallback();
        assert_eq!(poll_once(&mut sleep, &waker_a), Poll::Pending);

        // Past/zero deadline fires immediately and stays sticky Ready(()).
        sleep.reset(Instant::now());
        assert_eq!(poll_once(&mut sleep, &waker_a), Poll::Ready(()));
        assert_eq!(poll_once(&mut sleep, &waker_a), Poll::Ready(()));

        // Earlier -> later reset suppresses old deadline (widened for loaded CI runners).
        sleep.reset(Instant::now() + Duration::from_millis(80));
        assert_eq!(poll_once(&mut sleep, &waker_a), Poll::Pending);
        let t0 = Instant::now();
        sleep.reset(t0 + Duration::from_millis(260));
        assert_eq!(poll_once(&mut sleep, &waker_a), Poll::Pending);
        tokio::time::sleep(Duration::from_millis(110)).await;
        assert_eq!(counter_a.count(), 0);
        (&mut sleep).await;
        assert!(t0.elapsed() >= Duration::from_millis(220));

        // Later -> earlier reset preempts.
        sleep.reset(Instant::now() + Duration::from_millis(500));
        assert_eq!(poll_once(&mut sleep, &waker_a), Poll::Pending);
        let t1 = Instant::now();
        sleep.reset(t1 + Duration::from_millis(10));
        (&mut sleep).await;
        assert!(t1.elapsed() < Duration::from_millis(250));

        // Sticky Ready(()) after fire, and cancel() from Fired preserves the
        // deregistered boxed Sleep across steady-state flushes without re-boxing.
        for _ in 0..4 {
            assert_eq!(poll_once(&mut sleep, &waker_a), Poll::Ready(()));
        }
        sleep.cancel();
        assert!(matches!(
            sleep.backend,
            SleepBackend::Fallback(FallbackState::Disarmed { sleep: Some(_) })
        ));

        // Resetting an Armed sleep to a past deadline releases the prior Waker
        // without synchronously waking it (parity with Windows driver backend).
        let past_reset_counter = CountingWaker::new();
        let past_reset_waker = Waker::from(Arc::clone(&past_reset_counter));
        sleep.reset(Instant::now() + Duration::from_millis(500));
        assert_eq!(poll_once(&mut sleep, &past_reset_waker), Poll::Pending);
        sleep.reset(Instant::now());
        assert_eq!(past_reset_counter.count(), 0);
        assert_eq!(poll_once(&mut sleep, &past_reset_waker), Poll::Ready(()));

        // cancel() and Drop produce zero spurious wakes.
        let cancel_counter = CountingWaker::new();
        let cancel_waker = Waker::from(Arc::clone(&cancel_counter));
        sleep.reset(Instant::now() + Duration::from_millis(20));
        assert_eq!(poll_once(&mut sleep, &cancel_waker), Poll::Pending);
        sleep.cancel();
        assert_eq!(poll_once(&mut sleep, &cancel_waker), Poll::Pending);

        let drop_counter = CountingWaker::new();
        let drop_waker = Waker::from(Arc::clone(&drop_counter));
        {
            let mut dropped = PreciseSleep::new_fallback();
            dropped.reset(Instant::now() + Duration::from_millis(20));
            assert_eq!(poll_once(&mut dropped, &drop_waker), Poll::Pending);
        }

        tokio::time::sleep(Duration::from_millis(55)).await;
        assert_eq!(cancel_counter.count(), 0);
        assert_eq!(drop_counter.count(), 0);

        // Waker replacement wakes only the replacement waker.
        sleep.reset(Instant::now() + Duration::from_millis(20));
        assert_eq!(poll_once(&mut sleep, &waker_a), Poll::Pending);
        let notified_b = counter_b.notify.notified();
        assert_eq!(poll_once(&mut sleep, &waker_b), Poll::Pending);
        tokio::time::timeout(Duration::from_secs(2), notified_b)
            .await
            .expect("fallback replacement waker should fire within 2s");
        assert_eq!(counter_a.count(), 0);
        assert_eq!(counter_b.count(), 1);
        assert_eq!(poll_once(&mut sleep, &waker_b), Poll::Ready(()));
    }
}
