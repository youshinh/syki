//! Shared lifecycle controller for managed `llama-server.exe` sidecar processes.
//!
//! Instantiated once per local AI feature (`syki-decision`, `syki-ghost`, `syki-lite`)
//! to provide consistent ephemeral port binding, startup serialization, generation-checked
//! stop cancellation, RAII child cleanup, lock-free child termination, `/health` polling,
//! non-blocking status inspection, and 30-second idle reclamation.

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// Default maximum time to wait for active [`SidecarLease`] holders to finish
/// before terminating a running child on a `model_path` switch.
const DEFAULT_LEASE_DRAIN_TIMEOUT: Duration = Duration::from_secs(65);

/// Maximum startup attempts when recovering from transient ephemeral port collisions
/// or early child exits during sidecar startup.
const MAX_STARTUP_ATTEMPTS: usize = 3;

/// Win32 process creation flag: suppress console window creation.
pub use crate::win_job::CREATE_NO_WINDOW;
/// Win32 process creation flag: run sidecar at below-normal CPU priority.
pub const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;

/// Returns `true` when a Vulkan GGML backend library sits beside `runtime_path`.
pub fn has_vulkan_backend(runtime_path: &Path) -> bool {
    let Some(dir) = runtime_path.parent() else {
        return false;
    };
    [
        "ggml-vulkan.dll",
        "libggml-vulkan.so",
        "libggml-vulkan.dylib",
    ]
    .iter()
    .any(|name| dir.join(name).is_file())
}

/// Feature-specific options for assembling a `llama-server.exe` command.
#[derive(Debug, Clone, Copy)]
pub struct LlamaServerCommandOptions<'a> {
    pub threads: usize,
    pub ctx_size: usize,
    pub parallel: Option<usize>,
    pub skip_chat_parsing: bool,
    pub alias: Option<&'a str>,
    pub reasoning_off: bool,
    pub reasoning_auto: bool,
    pub reasoning_format: Option<&'a str>,
    pub chat_template_kwargs: Option<&'a str>,
    pub gpu_layers: u32,
}

fn append_llama_server_flags(
    args: &mut Vec<String>,
    port: u16,
    opts: &LlamaServerCommandOptions<'_>,
) {
    args.push("--host".to_string());
    args.push("127.0.0.1".to_string());
    args.push("--port".to_string());
    args.push(port.to_string());
    args.push("-ngl".to_string());
    args.push(opts.gpu_layers.to_string());
    args.push("-t".to_string());
    args.push(opts.threads.to_string());
    if let Some(np) = opts.parallel {
        args.push("-np".to_string());
        args.push(np.to_string());
    }
    args.push("-c".to_string());
    args.push(opts.ctx_size.to_string());
    if opts.skip_chat_parsing {
        args.push("--skip-chat-parsing".to_string());
    }
    if opts.reasoning_off {
        args.push("--reasoning".to_string());
        args.push("off".to_string());
        args.push("--reasoning-budget".to_string());
        args.push("0".to_string());
    } else if opts.reasoning_auto {
        args.push("--reasoning".to_string());
        args.push("auto".to_string());
    }
    if let Some(fmt) = opts.reasoning_format {
        args.push("--reasoning-format".to_string());
        args.push(fmt.to_string());
    }
    if let Some(kwargs) = opts.chat_template_kwargs {
        args.push("--chat-template-kwargs".to_string());
        args.push(kwargs.to_string());
    }
    if let Some(alias) = opts.alias {
        args.push("--alias".to_string());
        args.push(alias.to_string());
    }
}

/// Builds a `Command` for `llama-server.exe` with working directory set to the runtime's
/// parent directory and standard + feature-specific flags applied.
pub fn build_llama_server_command(
    runtime_path: &Path,
    model_path: &Path,
    port: u16,
    opts: &LlamaServerCommandOptions<'_>,
) -> Command {
    let mut cmd = Command::new(runtime_path);
    cmd.current_dir(runtime_path.parent().unwrap_or_else(|| Path::new(".")))
        .arg("-m")
        .arg(model_path);
    let mut flags = Vec::with_capacity(14);
    append_llama_server_flags(&mut flags, port, opts);
    cmd.args(flags);
    cmd
}

/// Per-feature configuration for a [`LlamaSidecar`] instance.
#[derive(Debug, Clone, Copy)]
pub struct SidecarConfig {
    /// Display label used in error messages (e.g. `"syki-decision"`, `"syki-ghost"`, `"syki-lite"`).
    pub label: &'static str,
    /// HTTP path suffix appended to `http://127.0.0.1:{port}` (e.g. `"/completion"`, `"/v1/completions"`, `"/v1"`).
    pub endpoint_suffix: &'static str,
    /// Idle duration in seconds before the background watcher terminates the sidecar.
    pub idle_sleep_secs: u64,
    /// Maximum total time in milliseconds to poll `/health` during startup.
    pub health_poll_timeout_ms: u64,
    /// Per-request HTTP timeout in milliseconds for `/health` probes.
    pub health_request_timeout_ms: u64,
    /// Sleep interval in milliseconds between `/health` probes.
    pub poll_interval_ms: u64,
    /// Windows process creation flags passed to `CommandExt::creation_flags`.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub creation_flags: u32,
}

struct SidecarState {
    child: Option<Child>,
    port: u16,
    last_used: Instant,
    model_path: Option<PathBuf>,
    generation: u64,
    in_flight: usize,
    lease_epoch: u64,
}

struct SidecarShared {
    state: Mutex<SidecarState>,
    in_flight_cv: Condvar,
}

/// RAII lease guarding an active request against mid-inference model switches and idle reaping.
///
/// While at least one [`SidecarLease`] is alive for the current sidecar instance, model switches
/// wait for `in_flight` to drain to zero (up to a bounded timeout) and the idle watcher skips
/// reclamation. Explicit `stop()` calls still terminate immediately.
pub struct SidecarLease {
    shared: Arc<SidecarShared>,
    url: String,
    epoch: u64,
}

impl SidecarLease {
    /// Returns the loopback endpoint URL for this leased sidecar.
    pub fn url(&self) -> &str {
        &self.url
    }
}

impl std::fmt::Debug for SidecarLease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SidecarLease")
            .field("url", &self.url)
            .field("epoch", &self.epoch)
            .finish()
    }
}

impl Drop for SidecarLease {
    fn drop(&mut self) {
        let mut st = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if st.lease_epoch == self.epoch && st.in_flight > 0 {
            st.in_flight -= 1;
            st.last_used = Instant::now();
            if st.in_flight == 0 {
                self.shared.in_flight_cv.notify_all();
            }
        }
    }
}

fn assign_child_to_job(child: &Child) -> Result<(), String> {
    crate::win_job::assign_child_to_shared_job(child)
}

/// Managed `llama-server.exe` sidecar lifecycle controller, instantiated per feature.
pub struct LlamaSidecar {
    config: SidecarConfig,
    shared: OnceLock<Arc<SidecarShared>>,
    startup_lock: OnceLock<Mutex<()>>,
    idle_watcher_started: AtomicBool,
    stop_generation: AtomicU64,
}

fn terminate_child(mut child: Child) {
    let _ = child.kill();
    let _ = child.wait();
}

struct ChildCleanupGuard(Option<Child>);

impl ChildCleanupGuard {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }

    fn as_mut(&mut self) -> Option<&mut Child> {
        self.0.as_mut()
    }

    fn take(&mut self) -> Option<Child> {
        self.0.take()
    }
}

impl Drop for ChildCleanupGuard {
    fn drop(&mut self) {
        if let Some(child) = self.0.take() {
            terminate_child(child);
        }
    }
}

fn pick_ephemeral_port() -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("failed to allocate local port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("failed to inspect local port: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

fn is_retryable_startup_error(err: &str, child_exited: bool) -> bool {
    let lower = err.to_ascii_lowercase();
    if lower.contains("cancelled") || lower.contains("canceled") || lower.contains("health timeout")
    {
        return false;
    }
    if child_exited {
        return true;
    }
    lower.contains("exited early")
        || lower.contains("port collision")
        || lower.contains("port in use")
        || lower.contains("address in use")
        || lower.contains("addrinuse")
        || lower.contains("bind")
}

impl LlamaSidecar {
    /// Creates a new sidecar controller suitable for `static` initialization.
    pub const fn new(config: SidecarConfig) -> Self {
        Self {
            config,
            shared: OnceLock::new(),
            startup_lock: OnceLock::new(),
            idle_watcher_started: AtomicBool::new(false),
            stop_generation: AtomicU64::new(0),
        }
    }

    fn shared(&self) -> &Arc<SidecarShared> {
        self.shared.get_or_init(|| {
            Arc::new(SidecarShared {
                state: Mutex::new(SidecarState {
                    child: None,
                    port: 0,
                    last_used: Instant::now(),
                    model_path: None,
                    generation: 0,
                    in_flight: 0,
                    lease_epoch: 0,
                }),
                in_flight_cv: Condvar::new(),
            })
        })
    }

    fn state(&self) -> &Mutex<SidecarState> {
        &self.shared().state
    }

    fn make_lease(&self, port: u16, epoch: u64) -> SidecarLease {
        SidecarLease {
            shared: Arc::clone(self.shared()),
            url: self.endpoint_url(port),
            epoch,
        }
    }

    fn startup_lock(&self) -> &Mutex<()> {
        self.startup_lock.get_or_init(|| Mutex::new(()))
    }

    fn endpoint_url(&self, port: u16) -> String {
        format!("http://127.0.0.1:{port}{}", self.config.endpoint_suffix)
    }

    #[cfg(windows)]
    fn apply_creation_flags(&self, cmd: &mut Command) {
        use std::os::windows::process::CommandExt;
        if self.config.creation_flags != 0 {
            cmd.creation_flags(self.config.creation_flags);
        }
    }

    #[cfg(not(windows))]
    fn apply_creation_flags(&self, _cmd: &mut Command) {}

    fn take_idle_child_if(&self, require_idle_timeout: bool) -> Option<Child> {
        let shared = self.shared.get()?;
        let mut st = shared.state.lock().ok()?;
        if let Some(mut child) = st.child.take() {
            if let Ok(Some(_)) = child.try_wait() {
                st.port = 0;
                st.model_path = None;
                st.in_flight = 0;
                st.lease_epoch = st.lease_epoch.wrapping_add(1);
                shared.in_flight_cv.notify_all();
                None
            } else if st.in_flight == 0
                && (!require_idle_timeout
                    || st.last_used.elapsed() >= Duration::from_secs(self.config.idle_sleep_secs))
            {
                st.port = 0;
                st.model_path = None;
                st.lease_epoch = st.lease_epoch.wrapping_add(1);
                shared.in_flight_cv.notify_all();
                Some(child)
            } else {
                st.child = Some(child);
                None
            }
        } else {
            None
        }
    }

    fn take_idle_child(&self) -> Option<Child> {
        self.take_idle_child_if(true)
    }

    #[cfg(test)]
    fn reap_idle_once(&self) -> bool {
        if let Some(child) = self.take_idle_child() {
            terminate_child(child);
            true
        } else {
            false
        }
    }

    fn spawn_idle_watcher(&'static self) {
        if self.idle_watcher_started.swap(true, Ordering::SeqCst) {
            return;
        }
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(30));
            if let Some(child) = self.take_idle_child() {
                terminate_child(child);
            }
        });
    }

    fn wait_for_health(&self, child: &mut Child, port: u16, start_gen: u64) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_millis(self.config.health_poll_timeout_ms);
        let url = format!("http://127.0.0.1:{port}/health");
        let agent = crate::http_client::HttpClient::builder()
            .timeout(Duration::from_millis(self.config.health_request_timeout_ms))
            .build();
        loop {
            if self.stop_generation.load(Ordering::Acquire) != start_gen {
                return Err(format!("{} sidecar startup cancelled", self.config.label));
            }
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!(
                    "{} sidecar exited early with status {status}",
                    self.config.label
                ));
            }
            if Instant::now() >= deadline {
                break;
            }
            if let Ok(resp) = agent.get(&url).call() {
                if resp.status() == 200 {
                    return Ok(());
                }
            }
            if self.stop_generation.load(Ordering::Acquire) != start_gen {
                return Err(format!("{} sidecar startup cancelled", self.config.label));
            }
            std::thread::sleep(Duration::from_millis(self.config.poll_interval_ms));
        }
        Err(format!(
            "{} sidecar health timeout on port {port}",
            self.config.label
        ))
    }

    fn try_reuse_running(&self, model_path: &Path) -> Result<Option<SidecarLease>, String> {
        let mut st = self
            .state()
            .lock()
            .map_err(|_| format!("{} server state mutex poisoned", self.config.label))?;
        if let Some(ref mut child) = st.child {
            let alive = matches!(child.try_wait(), Ok(None));
            let same_model = st.model_path.as_deref() == Some(model_path);
            if alive && same_model && st.port > 0 {
                st.last_used = Instant::now();
                st.in_flight += 1;
                return Ok(Some(self.make_lease(st.port, st.lease_epoch)));
            }
        }
        Ok(None)
    }

    /// Testable core lifecycle hook that accepts custom spawn and health-wait closures.
    pub fn ensure_running_with<S, W>(
        &self,
        model_path: PathBuf,
        spawn_child: S,
        wait_health: W,
    ) -> Result<SidecarLease, String>
    where
        S: FnMut(&Path, u16) -> Result<Child, String>,
        W: FnMut(&mut Child, u16, u64) -> Result<(), String>,
    {
        self.ensure_running_with_drain_timeout(
            model_path,
            DEFAULT_LEASE_DRAIN_TIMEOUT,
            spawn_child,
            wait_health,
        )
    }

    fn ensure_running_with_drain_timeout<S, W>(
        &self,
        model_path: PathBuf,
        drain_timeout: Duration,
        mut spawn_child: S,
        mut wait_health: W,
    ) -> Result<SidecarLease, String>
    where
        S: FnMut(&Path, u16) -> Result<Child, String>,
        W: FnMut(&mut Child, u16, u64) -> Result<(), String>,
    {
        if let Some(lease) = self.try_reuse_running(&model_path)? {
            return Ok(lease);
        }

        let _startup_guard = self
            .startup_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());

        let (start_gen, old_child) = {
            let mut st = self
                .state()
                .lock()
                .map_err(|_| format!("{} server state mutex poisoned", self.config.label))?;
            if let Some(ref mut child) = st.child {
                let alive = matches!(child.try_wait(), Ok(None));
                let same_model = st.model_path.as_deref() == Some(model_path.as_path());
                if alive && same_model && st.port > 0 {
                    st.last_used = Instant::now();
                    st.in_flight += 1;
                    return Ok(self.make_lease(st.port, st.lease_epoch));
                }
            }
            let wait_gen = st.generation;
            if st.child.is_some() && st.in_flight > 0 {
                let drain_deadline = Instant::now() + drain_timeout;
                while st.in_flight > 0 && st.child.is_some() && st.generation == wait_gen {
                    if let Some(ref mut c) = st.child {
                        if !matches!(c.try_wait(), Ok(None)) {
                            break;
                        }
                    }
                    let Some(rem) = drain_deadline.checked_duration_since(Instant::now()) else {
                        break;
                    };
                    if rem.is_zero() {
                        break;
                    }
                    let (guard, timeout_res) = self
                        .shared()
                        .in_flight_cv
                        .wait_timeout(st, rem)
                        .unwrap_or_else(|e| e.into_inner());
                    st = guard;
                    if timeout_res.timed_out() {
                        break;
                    }
                }
            }
            let old_child = st.child.take();
            st.port = 0;
            st.model_path = None;
            st.in_flight = 0;
            st.lease_epoch = st.lease_epoch.wrapping_add(1);
            (wait_gen, old_child)
        };

        if let Some(old) = old_child {
            terminate_child(old);
        }

        let (port, mut child_guard) = {
            let mut last_err: Option<String> = None;
            let mut started: Option<(u16, ChildCleanupGuard)> = None;
            for attempt in 1..=MAX_STARTUP_ATTEMPTS {
                if self.stop_generation.load(Ordering::Acquire) != start_gen {
                    return Err(format!("{} sidecar startup cancelled", self.config.label));
                }

                let port = pick_ephemeral_port()?;
                let child = match spawn_child(&model_path, port) {
                    Ok(c) => c,
                    Err(e) => {
                        if self.stop_generation.load(Ordering::Acquire) != start_gen {
                            return Err(format!("{} sidecar startup cancelled", self.config.label));
                        }
                        if attempt < MAX_STARTUP_ATTEMPTS && is_retryable_startup_error(&e, false) {
                            last_err = Some(e);
                            continue;
                        }
                        return Err(e);
                    }
                };
                let mut guard = ChildCleanupGuard::new(child);

                let health_res = {
                    let child_ref = guard.as_mut().expect("child_guard must hold spawned child");
                    wait_health(child_ref, port, start_gen)
                };
                match health_res {
                    Ok(()) => {
                        started = Some((port, guard));
                        break;
                    }
                    Err(e) => {
                        let child_exited = guard
                            .as_mut()
                            .map(|c| matches!(c.try_wait(), Ok(Some(_))))
                            .unwrap_or(false);
                        drop(guard);
                        if self.stop_generation.load(Ordering::Acquire) != start_gen {
                            return Err(format!("{} sidecar startup cancelled", self.config.label));
                        }
                        if attempt < MAX_STARTUP_ATTEMPTS
                            && is_retryable_startup_error(&e, child_exited)
                        {
                            last_err = Some(e);
                            continue;
                        }
                        return Err(e);
                    }
                }
            }
            match started {
                Some(pair) => pair,
                None => {
                    return Err(last_err.unwrap_or_else(|| {
                        format!("{} sidecar failed to start", self.config.label)
                    }));
                }
            }
        };

        let lease_epoch = {
            let mut st = self
                .state()
                .lock()
                .map_err(|_| format!("{} server state mutex poisoned", self.config.label))?;
            if st.generation != start_gen {
                None
            } else {
                st.child = child_guard.take();
                st.port = port;
                st.last_used = Instant::now();
                st.model_path = Some(model_path);
                st.lease_epoch = st.lease_epoch.wrapping_add(1);
                st.in_flight = 1;
                Some(st.lease_epoch)
            }
        };

        let Some(epoch) = lease_epoch else {
            drop(child_guard);
            return Err(format!("{} sidecar startup cancelled", self.config.label));
        };

        Ok(self.make_lease(port, epoch))
    }

    /// Ensures the sidecar is running for `model_path`, starting the idle watcher if needed,
    /// and returns an active [`SidecarLease`] for its configured loopback endpoint URL.
    pub fn ensure_running<F>(
        &'static self,
        model_path: PathBuf,
        mut build_command: F,
    ) -> Result<SidecarLease, String>
    where
        F: FnMut(&Path, u16) -> Result<Command, String>,
    {
        self.spawn_idle_watcher();

        self.ensure_running_with(
            model_path,
            |mp, port| {
                let mut cmd = build_command(mp, port)?;
                cmd.stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null());
                self.apply_creation_flags(&mut cmd);
                let child = cmd
                    .spawn()
                    .map_err(|e| format!("failed to launch {} runtime: {e}", self.config.label))?;
                if let Err(e) = assign_child_to_job(&child) {
                    terminate_child(child);
                    return Err(format!(
                        "failed to assign {} runtime to job object: {e}",
                        self.config.label
                    ));
                }
                Ok(child)
            },
            |child, port, start_gen| self.wait_for_health(child, port, start_gen),
        )
    }

    /// Returns `(running, port)` without blocking on in-flight startup.
    ///
    /// Checks `child.try_wait()` and clears exited child handles.
    pub fn status(&self) -> (bool, u16) {
        let mut st = self.state().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ref mut child) = st.child {
            match child.try_wait() {
                Ok(None) => (true, st.port),
                _ => {
                    st.child = None;
                    st.port = 0;
                    st.model_path = None;
                    st.in_flight = 0;
                    st.lease_epoch = st.lease_epoch.wrapping_add(1);
                    self.shared().in_flight_cv.notify_all();
                    (false, 0)
                }
            }
        } else {
            (false, 0)
        }
    }

    fn take_child_for_stop(&self) -> Option<Child> {
        let mut st = self.state().lock().unwrap_or_else(|e| e.into_inner());
        st.generation = st.generation.wrapping_add(1);
        self.stop_generation.store(st.generation, Ordering::Release);
        st.port = 0;
        st.model_path = None;
        st.in_flight = 0;
        st.lease_epoch = st.lease_epoch.wrapping_add(1);
        self.shared().in_flight_cv.notify_all();
        st.child.take()
    }

    /// Stops the running sidecar (if any) and cancels any in-flight startup.
    ///
    /// Never holds the state mutex while terminating the child process.
    pub fn stop(&self) {
        if let Some(child) = self.take_child_for_stop() {
            terminate_child(child);
        }
    }

    /// Lease-safe, non-blocking idle reclamation for tray-hide and detach teardown paths.
    ///
    /// If a sidecar child is currently running and unleased (`in_flight == 0`),
    /// increments `lease_epoch`, clears `child`, `port`, and `model_path` immediately,
    /// and terminates the child process on a background thread without waiting for
    /// `idle_sleep_secs`. Leaves leased sidecars (`in_flight > 0`) and in-progress
    /// startups untouched.
    pub fn reap_if_idle_async(&self) -> bool {
        if let Some(child) = self.take_idle_child_if(false) {
            std::thread::spawn(move || terminate_child(child));
            true
        } else {
            false
        }
    }

    /// Returns the current stop generation counter (used by tests to observe cancellation).
    #[cfg(test)]
    pub fn stop_generation(&self) -> u64 {
        self.stop_generation.load(Ordering::Acquire)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, AtomicUsize};
    use std::sync::{Arc, Barrier};

    use crate::test_support::spawn_dummy_child;

    #[cfg(windows)]
    use std::os::windows::process::CommandExt;

    fn test_sidecar(suffix: &'static str) -> Arc<LlamaSidecar> {
        Arc::new(LlamaSidecar::new(SidecarConfig {
            label: "test-sidecar",
            endpoint_suffix: suffix,
            idle_sleep_secs: 300,
            health_poll_timeout_ms: 10_000,
            health_request_timeout_ms: 500,
            poll_interval_ms: 50,
            creation_flags: CREATE_NO_WINDOW,
        }))
    }

    struct StopSidecarOnDrop(Arc<LlamaSidecar>);
    impl Drop for StopSidecarOnDrop {
        fn drop(&mut self) {
            self.0.stop();
        }
    }

    fn spawn_exiting_child() -> Result<Child, String> {
        #[cfg(windows)]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "exit", "0"]);
            c.creation_flags(CREATE_NO_WINDOW);
            c
        };
        #[cfg(not(windows))]
        let mut cmd = Command::new("true");
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("failed to spawn exiting child: {e}"))
    }

    #[test]
    fn status_does_not_block_during_slow_startup() {
        let sidecar = test_sidecar("/completion");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let poll_started = Arc::new(Barrier::new(2));
        let poll_started_bg = Arc::clone(&poll_started);
        let sidecar_bg = Arc::clone(&sidecar);

        let handle = std::thread::spawn(move || {
            sidecar_bg.ensure_running_with(
                PathBuf::from("test-nonblocking.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| {
                    poll_started_bg.wait();
                    std::thread::sleep(Duration::from_millis(400));
                    Ok(())
                },
            )
        });

        poll_started.wait();
        let t0 = Instant::now();
        let (running, port) = sidecar.status();
        let elapsed = t0.elapsed();

        assert!(
            elapsed < Duration::from_millis(150),
            "status() blocked for {:?} during 400ms startup poll (expected < 150ms)",
            elapsed
        );
        assert!(!running);
        assert_eq!(port, 0);

        let lease = handle.join().expect("startup thread panicked").unwrap();
        assert!(
            lease.url().starts_with("http://127.0.0.1:") && lease.url().ends_with("/completion")
        );
        let (running_after, port_after) = sidecar.status();
        assert!(running_after);
        assert!(port_after > 0);
    }

    #[test]
    fn concurrent_ensure_running_spawns_only_once_and_shares_url() {
        let sidecar = test_sidecar("/v1/completions");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let spawn_count = AtomicUsize::new(0);
        let start_barrier = Barrier::new(2);
        let model = PathBuf::from("test-concurrent.gguf");

        let (lease1, lease2) = std::thread::scope(|s| {
            let mut handles = Vec::with_capacity(2);
            for _ in 0..2 {
                let mp = model.clone();
                let sidecar_ref = &sidecar;
                let spawn_ref = &spawn_count;
                let barrier_ref = &start_barrier;
                handles.push(s.spawn(move || {
                    barrier_ref.wait();
                    sidecar_ref.ensure_running_with(
                        mp,
                        |_, _| {
                            spawn_ref.fetch_add(1, Ordering::SeqCst);
                            spawn_dummy_child()
                        },
                        |_, _, _| {
                            std::thread::sleep(Duration::from_millis(150));
                            Ok(())
                        },
                    )
                }));
            }
            let lease1 = handles
                .remove(0)
                .join()
                .expect("thread 1 panicked")
                .unwrap();
            let lease2 = handles
                .remove(0)
                .join()
                .expect("thread 2 panicked")
                .unwrap();
            (lease1, lease2)
        });

        assert_eq!(
            lease1.url(),
            lease2.url(),
            "both concurrent callers must receive the same URL"
        );
        assert_eq!(
            spawn_count.load(Ordering::SeqCst),
            1,
            "concurrent cold starts must spawn only one child process"
        );
        assert!(lease1.url().ends_with("/v1/completions"));
    }

    #[test]
    fn stop_during_startup_cancels_and_cleans_up_child() {
        let sidecar = test_sidecar("/v1");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let poll_started = Arc::new(Barrier::new(2));
        let poll_started_bg = Arc::clone(&poll_started);
        let child_pid = Arc::new(AtomicU32::new(0));
        let child_pid_bg = Arc::clone(&child_pid);
        let sidecar_bg = Arc::clone(&sidecar);

        let handle = std::thread::spawn(move || {
            let sidecar_ref = Arc::clone(&sidecar_bg);
            sidecar_bg.ensure_running_with(
                PathBuf::from("test-stop-mid-startup.gguf"),
                |_, _| {
                    let c = spawn_dummy_child()?;
                    child_pid_bg.store(c.id(), Ordering::Release);
                    Ok(c)
                },
                move |_, _, start_gen| {
                    poll_started_bg.wait();
                    let deadline = Instant::now() + Duration::from_millis(500);
                    while Instant::now() < deadline {
                        if sidecar_ref.stop_generation() != start_gen {
                            return Err("test-sidecar sidecar startup cancelled".to_string());
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Ok(())
                },
            )
        });

        poll_started.wait();
        let t0 = Instant::now();
        sidecar.stop();
        let stop_elapsed = t0.elapsed();

        assert!(
            stop_elapsed < Duration::from_millis(150),
            "stop() blocked for {:?} during startup (expected < 150ms)",
            stop_elapsed
        );

        let result = handle.join().expect("startup thread panicked");
        assert!(result.is_err());
        assert!(child_pid.load(Ordering::Acquire) > 0);
        assert_eq!(sidecar.status(), (false, 0));
    }

    #[test]
    fn stop_after_poll_but_before_commit_discards_child() {
        let sidecar = test_sidecar("/v1");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let poll_started = Arc::new(Barrier::new(2));
        let stop_done = Arc::new(Barrier::new(2));
        let poll_started_bg = Arc::clone(&poll_started);
        let stop_done_bg = Arc::clone(&stop_done);
        let sidecar_bg = Arc::clone(&sidecar);

        let handle = std::thread::spawn(move || {
            sidecar_bg.ensure_running_with(
                PathBuf::from("test-stop-before-commit.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| {
                    poll_started_bg.wait();
                    stop_done_bg.wait();
                    Ok(())
                },
            )
        });

        poll_started.wait();
        sidecar.stop();
        stop_done.wait();

        let result = handle.join().expect("startup thread panicked");
        assert!(result.is_err());
        assert_eq!(sidecar.status(), (false, 0));
    }

    #[test]
    fn status_clears_exited_child_handle_via_try_wait() {
        let sidecar = test_sidecar("/v1");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let lease = sidecar
            .ensure_running_with(
                PathBuf::from("test-exited-child.gguf"),
                |_, _| spawn_exiting_child(),
                |_, _, _| Ok(()),
            )
            .expect("startup with exiting child should commit");
        assert!(lease.url().starts_with("http://127.0.0.1:") && lease.url().ends_with("/v1"));

        // Wait briefly for the short-lived child process to exit.
        let deadline = Instant::now() + Duration::from_secs(2);
        let mut observed_stopped = false;
        while Instant::now() < deadline {
            if sidecar.status() == (false, 0) {
                observed_stopped = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(
            observed_stopped,
            "status() must detect exited child via try_wait() and report (false, 0)"
        );

        let st = sidecar.state().lock().unwrap();
        assert!(st.child.is_none());
        assert_eq!(st.port, 0);
        assert!(st.model_path.is_none());
    }

    #[test]
    fn stop_advances_generation_and_allows_immediate_restart() {
        let sidecar = test_sidecar("/completion");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let lease1 = sidecar
            .ensure_running_with(
                PathBuf::from("test-stop-1.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("initial startup should succeed");
        assert!(lease1.url().ends_with("/completion"));
        assert!(sidecar.status().0);
        let gen_before = sidecar.stop_generation();

        sidecar.stop();

        assert_eq!(sidecar.stop_generation(), gen_before + 1);
        assert_eq!(sidecar.status(), (false, 0));

        // Immediate subsequent startup must succeed cleanly after stop.
        let lease2 = sidecar
            .ensure_running_with(
                PathBuf::from("test-stop-2.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("immediate restart after stop should succeed");
        assert!(lease2.url().ends_with("/completion"));
        assert!(sidecar.status().0);
    }

    #[test]
    fn model_switch_waits_for_active_lease_to_drop() {
        let sidecar = test_sidecar("/v1");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let lease_a = sidecar
            .ensure_running_with(
                PathBuf::from("syki-lite-v5.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("initial model A startup should succeed");
        let port_a = sidecar.status().1;

        let switch_spawned = Arc::new(AtomicBool::new(false));
        let switch_spawned_bg = Arc::clone(&switch_spawned);
        let sidecar_bg = Arc::clone(&sidecar);
        let switch_handle = std::thread::spawn(move || {
            sidecar_bg.ensure_running_with(
                PathBuf::from("syki-diagram-v3.gguf"),
                |_, _| {
                    switch_spawned_bg.store(true, Ordering::SeqCst);
                    spawn_dummy_child()
                },
                |_, _, _| Ok(()),
            )
        });

        // Give the switching thread time to enter the drain wait.
        std::thread::sleep(Duration::from_millis(120));
        assert!(
            !switch_spawned.load(Ordering::SeqCst),
            "model switch must not spawn replacement while active lease is held"
        );
        assert_eq!(
            sidecar.status(),
            (true, port_a),
            "model A child must remain running while its lease is held"
        );

        // Dropping the lease must unblock the model switch promptly.
        let drop_time = Instant::now();
        drop(lease_a);

        let lease_b = switch_handle
            .join()
            .expect("switch thread panicked")
            .expect("model B switch should succeed after lease drop");
        assert!(
            switch_spawned.load(Ordering::SeqCst),
            "model switch should spawn replacement after lease drops"
        );
        assert!(
            drop_time.elapsed() < Duration::from_secs(2),
            "model switch took too long after lease drop: {:?}",
            drop_time.elapsed()
        );
        assert!(lease_b.url().ends_with("/v1"));
        assert!(sidecar.status().0);
    }

    #[test]
    fn model_switch_proceeds_after_bounded_drain_timeout() {
        let sidecar = test_sidecar("/v1");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let _held_lease = sidecar
            .ensure_running_with(
                PathBuf::from("model-stuck.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("initial startup should succeed");

        let t0 = Instant::now();
        let lease_b = sidecar
            .ensure_running_with_drain_timeout(
                PathBuf::from("model-next.gguf"),
                Duration::from_millis(120),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("model switch should proceed once drain timeout elapses");
        let elapsed = t0.elapsed();
        assert!(
            elapsed >= Duration::from_millis(100) && elapsed < Duration::from_secs(2),
            "expected bounded wait around 120ms, got {:?}",
            elapsed
        );
        assert!(lease_b.url().ends_with("/v1"));
        assert!(sidecar.status().0);

        // Dropping the stale lease from the old epoch must not corrupt the new epoch's in_flight.
        drop(_held_lease);
        let st = sidecar.state().lock().unwrap();
        assert_eq!(st.in_flight, 1);
    }

    #[test]
    fn idle_watcher_does_not_kill_leased_sidecar_and_reaps_after_drop() {
        let sidecar = Arc::new(LlamaSidecar::new(SidecarConfig {
            label: "test-idle-lease",
            endpoint_suffix: "/v1",
            idle_sleep_secs: 0,
            health_poll_timeout_ms: 5_000,
            health_request_timeout_ms: 500,
            poll_interval_ms: 50,
            creation_flags: CREATE_NO_WINDOW,
        }));
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let lease = sidecar
            .ensure_running_with(
                PathBuf::from("test-idle.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("startup should succeed");

        std::thread::sleep(Duration::from_millis(20));
        assert!(
            !sidecar.reap_idle_once(),
            "idle watcher must not kill sidecar while a SidecarLease is held"
        );
        assert!(sidecar.status().0);

        drop(lease);
        std::thread::sleep(Duration::from_millis(20));
        assert!(
            sidecar.reap_idle_once(),
            "idle watcher must reap sidecar once all leases drop and idle_sleep_secs elapsed"
        );
        assert_eq!(sidecar.status(), (false, 0));
    }

    #[test]
    fn stop_terminates_immediately_even_while_lease_is_held() {
        let sidecar = test_sidecar("/v1");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let lease = sidecar
            .ensure_running_with(
                PathBuf::from("test-stop-while-leased.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("startup should succeed");
        assert!(sidecar.status().0);

        let t0 = Instant::now();
        sidecar.stop();
        assert!(
            t0.elapsed() < Duration::from_secs(2),
            "stop must not wait for active leases (took {:?})",
            t0.elapsed()
        );
        assert_eq!(sidecar.status(), (false, 0));
        drop(lease);
    }

    #[cfg(windows)]
    #[test]
    fn job_object_accepts_spawned_child_handle() {
        let mut child = spawn_dummy_child().expect("spawn dummy child");
        let res = assign_child_to_job(&child);
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            res.is_ok(),
            "assign_child_to_job should succeed on Windows: {:?}",
            res
        );
    }

    #[test]
    fn early_child_exit_on_port_collision_retries_with_new_port_and_succeeds() {
        let sidecar = test_sidecar("/v1");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let attempts = Arc::new(AtomicU32::new(0));
        let seen_ports = Arc::new(Mutex::new(Vec::new()));
        let attempts_spawn = Arc::clone(&attempts);
        let ports_spawn = Arc::clone(&seen_ports);

        let lease = sidecar
            .ensure_running_with(
                PathBuf::from("test-port-collision-retry.gguf"),
                move |_, port| {
                    let n = attempts_spawn.fetch_add(1, Ordering::SeqCst) + 1;
                    ports_spawn.lock().unwrap().push(port);
                    if n < 3 {
                        spawn_exiting_child()
                    } else {
                        spawn_dummy_child()
                    }
                },
                |child, port, _| {
                    let deadline = Instant::now() + Duration::from_secs(2);
                    loop {
                        if let Ok(Some(status)) = child.try_wait() {
                            return Err(format!(
                                "test-sidecar sidecar exited early with status {status} on port {port}"
                            ));
                        }
                        if Instant::now() >= deadline {
                            return Ok(());
                        }
                        // For the dummy child (3rd attempt), succeed promptly.
                        if attempts.load(Ordering::SeqCst) >= 3 {
                            return Ok(());
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                },
            )
            .expect("startup should retry and succeed on attempt 3");

        assert_eq!(attempts.load(Ordering::SeqCst), 3);
        let ports = seen_ports.lock().unwrap();
        assert_eq!(ports.len(), 3);
        assert!(
            lease.url().contains(&format!(":{}", ports[2])),
            "lease URL {} should use final successful port {}",
            lease.url(),
            ports[2]
        );
        assert_eq!(sidecar.status(), (true, ports[2]));
    }

    #[test]
    fn retry_loop_stops_after_max_attempts_on_persistent_early_exit() {
        let sidecar = test_sidecar("/v1");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let attempts = Arc::new(AtomicU32::new(0));
        let attempts_spawn = Arc::clone(&attempts);

        let err = sidecar
            .ensure_running_with(
                PathBuf::from("test-persistent-early-exit.gguf"),
                move |_, _| {
                    attempts_spawn.fetch_add(1, Ordering::SeqCst);
                    spawn_exiting_child()
                },
                |_, _, _| Err("test-sidecar sidecar exited early with status 1".to_string()),
            )
            .expect_err("persistent early exit must fail after MAX_STARTUP_ATTEMPTS");

        assert_eq!(attempts.load(Ordering::SeqCst), MAX_STARTUP_ATTEMPTS as u32);
        assert!(err.contains("exited early"));
        assert_eq!(sidecar.status(), (false, 0));
    }

    #[test]
    fn stop_during_retry_loop_cancels_startup_immediately() {
        let sidecar = test_sidecar("/v1");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let attempt_started = Arc::new(Barrier::new(2));
        let stop_called = Arc::new(Barrier::new(2));
        let attempts = Arc::new(AtomicU32::new(0));

        let attempt_started_bg = Arc::clone(&attempt_started);
        let stop_called_bg = Arc::clone(&stop_called);
        let attempts_bg = Arc::clone(&attempts);
        let sidecar_bg = Arc::clone(&sidecar);

        let handle = std::thread::spawn(move || {
            sidecar_bg.ensure_running_with(
                PathBuf::from("test-stop-during-retry.gguf"),
                move |_, _| {
                    attempts_bg.fetch_add(1, Ordering::SeqCst);
                    spawn_exiting_child()
                },
                move |_, _, _| {
                    attempt_started_bg.wait();
                    stop_called_bg.wait();
                    // Return a retryable early-exit error right after stop() fired.
                    Err("test-sidecar sidecar exited early with status 1".to_string())
                },
            )
        });

        attempt_started.wait();
        sidecar.stop();
        stop_called.wait();

        let err = handle
            .join()
            .expect("startup thread panicked")
            .expect_err("stop() during retry loop must cancel startup immediately");

        assert!(
            err.contains("cancelled"),
            "expected cancellation error, got: {err}"
        );
        assert_eq!(
            attempts.load(Ordering::SeqCst),
            1,
            "stop() must prevent any further retry attempts"
        );
        assert_eq!(sidecar.status(), (false, 0));
    }

    #[test]
    fn reap_if_idle_async_terminates_unleased_sidecar_before_idle_timeout() {
        // test_sidecar uses idle_sleep_secs = 300.
        let sidecar = test_sidecar("/v1");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        // Never-started sidecar returns false without initializing shared state.
        assert!(!sidecar.reap_if_idle_async());
        assert!(sidecar.shared.get().is_none());

        let lease = sidecar
            .ensure_running_with(
                PathBuf::from("test-reap-idle.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("startup should succeed");
        let epoch_before = sidecar.state().lock().unwrap().lease_epoch;
        drop(lease);

        let t0 = Instant::now();
        assert!(
            sidecar.reap_if_idle_async(),
            "unleased sidecar must be reaped immediately without waiting for idle_sleep_secs"
        );
        assert!(
            t0.elapsed() < Duration::from_millis(250),
            "reap_if_idle_async must remain non-blocking (took {:?})",
            t0.elapsed()
        );
        assert_eq!(sidecar.status(), (false, 0));
        assert_eq!(
            sidecar.state().lock().unwrap().lease_epoch,
            epoch_before.wrapping_add(1),
            "reap_if_idle_async must advance lease_epoch"
        );
        assert!(
            !sidecar.reap_if_idle_async(),
            "subsequent reap on already-stopped sidecar must be a no-op"
        );

        // Immediate restart after detach reap must succeed cleanly.
        let lease2 = sidecar
            .ensure_running_with(
                PathBuf::from("test-reap-idle-restart.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("restart after reap_if_idle_async should succeed");
        assert!(lease2.url().ends_with("/v1"));
        assert!(sidecar.status().0);
    }

    #[test]
    fn reap_if_idle_async_leaves_leased_sidecar_running_until_lease_drops() {
        let sidecar = test_sidecar("/completion");
        let _cleanup = StopSidecarOnDrop(Arc::clone(&sidecar));

        let lease = sidecar
            .ensure_running_with(
                PathBuf::from("test-reap-leased.gguf"),
                |_, _| spawn_dummy_child(),
                |_, _, _| Ok(()),
            )
            .expect("startup should succeed");
        let (running_before, port_before) = sidecar.status();
        assert!(running_before && port_before > 0);

        assert!(
            !sidecar.reap_if_idle_async(),
            "reap_if_idle_async must leave a leased sidecar (in_flight > 0) untouched"
        );
        assert_eq!(sidecar.status(), (true, port_before));

        drop(lease);

        assert!(
            sidecar.reap_if_idle_async(),
            "reap_if_idle_async must reap sidecar once active lease drops"
        );
        assert_eq!(sidecar.status(), (false, 0));
    }

    #[test]
    fn build_llama_server_command_applies_base_and_optional_flags() {
        let model = Path::new("C:/models/test.gguf");
        let runtime = Path::new("C:/runtime/llama-server.exe");

        let minimal_cmd = build_llama_server_command(
            runtime,
            model,
            18080,
            &LlamaServerCommandOptions {
                threads: 4,
                ctx_size: 2048,
                parallel: None,
                skip_chat_parsing: false,
                alias: None,
                reasoning_off: false,
                reasoning_auto: false,
                reasoning_format: None,
                chat_template_kwargs: None,
                gpu_layers: 0,
            },
        );
        assert_eq!(minimal_cmd.get_program(), runtime);
        assert_eq!(minimal_cmd.get_current_dir(), Some(Path::new("C:/runtime")));
        let minimal_args: Vec<String> = minimal_cmd
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert_eq!(
            minimal_args,
            vec![
                "-m",
                "C:/models/test.gguf",
                "--host",
                "127.0.0.1",
                "--port",
                "18080",
                "-ngl",
                "0",
                "-t",
                "4",
                "-c",
                "2048",
            ]
        );

        let full_opts = LlamaServerCommandOptions {
            threads: 8,
            ctx_size: 4096,
            parallel: Some(1),
            skip_chat_parsing: true,
            alias: Some("syki-diagram"),
            reasoning_off: true,
            reasoning_auto: false,
            reasoning_format: None,
            chat_template_kwargs: Some(r#"{"enable_thinking":false}"#),
            gpu_layers: 0,
        };
        let cmd = build_llama_server_command(runtime, model, 19999, &full_opts);
        assert_eq!(cmd.get_program(), runtime);
        assert_eq!(cmd.get_current_dir(), Some(Path::new("C:/runtime")));
        let cmd_args: Vec<String> = cmd
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        assert_eq!(
            cmd_args,
            vec![
                "-m",
                "C:/models/test.gguf",
                "--host",
                "127.0.0.1",
                "--port",
                "19999",
                "-ngl",
                "0",
                "-t",
                "8",
                "-np",
                "1",
                "-c",
                "4096",
                "--skip-chat-parsing",
                "--reasoning",
                "off",
                "--reasoning-budget",
                "0",
                "--chat-template-kwargs",
                r#"{"enable_thinking":false}"#,
                "--alias",
                "syki-diagram",
            ]
        );
    }
}
