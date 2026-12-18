//! Shell Pipe (`Ctrl+E`) execution with direct argv preference and optional
//! `cmd.exe /d /s /c` fallback, `CREATE_NO_WINDOW`, ANSI stripping, 10 MiB
//! output cap, timeout, and cancellation (#06).

use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::json;
use syki_core::rpc::RpcEvent;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};

use crate::rpc_dispatch::EventSender;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const MAX_CLI_OUTPUT_BYTES: usize = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
const PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);

/// RAII wrapper around a per-command Windows Job Object configured with
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` so the direct child and all descendant
/// processes are terminated on cancel, timeout, or guard drop.
struct ProcessJobGuard {
    handle: HANDLE,
}

impl ProcessJobGuard {
    fn new() -> windows::core::Result<Self> {
        unsafe {
            let handle = CreateJobObjectW(None, None)?;
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if let Err(err) = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            ) {
                let _ = CloseHandle(handle);
                return Err(err);
            }
            Ok(Self { handle })
        }
    }

    fn assign(&self, child: &Child) -> windows::core::Result<()> {
        let proc_handle = HANDLE(child.as_raw_handle());
        unsafe { AssignProcessToJobObject(self.handle, proc_handle) }
    }

    fn terminate(&self, exit_code: u32) {
        let _ = unsafe { TerminateJobObject(self.handle, exit_code) };
    }
}

impl Drop for ProcessJobGuard {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.handle) };
    }
}

/// Built-in commands handled internally by `cmd.exe` (no standalone executable).
const CMD_BUILTINS: &[&str] = &[
    "assoc", "break", "call", "cd", "chdir", "cls", "color", "copy", "date", "del", "dir", "echo",
    "endlocal", "erase", "for", "ftype", "goto", "if", "md", "mkdir", "mklink", "move", "path",
    "pause", "popd", "prompt", "pushd", "rd", "rem", "ren", "rename", "rmdir", "set", "setlocal",
    "shift", "start", "time", "title", "type", "ver", "verify", "vol",
];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommandResult {
    pub output: String,
    pub error: String,
    pub exit_code: i32,
}

/// Parsed representation of a CLI filter command line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ParsedCommand {
    /// Direct executable invocation without spawning `cmd.exe`.
    Direct { program: String, args: Vec<String> },
    /// Command requires `cmd.exe /d /s /c` (shell metacharacters or built-in).
    Shell { raw: String },
}

impl ParsedCommand {
    /// Returns the `(program, args)` tuple to evaluate against `PolicyDecisionEngine`.
    pub fn policy_target(&self) -> (&str, Vec<String>) {
        match self {
            ParsedCommand::Direct { program, args } => (program.as_str(), args.clone()),
            ParsedCommand::Shell { raw } => (
                "cmd.exe",
                vec![
                    "/d".to_string(),
                    "/s".to_string(),
                    "/c".to_string(),
                    raw.clone(),
                ],
            ),
        }
    }

    /// Reconstructs a normalized string representation for secondary validation.
    fn command_text(&self) -> String {
        match self {
            ParsedCommand::Direct { program, args } => {
                if args.is_empty() {
                    program.clone()
                } else {
                    let mut parts = Vec::with_capacity(args.len() + 1);
                    parts.push(program.as_str());
                    for arg in args {
                        parts.push(arg.as_str());
                    }
                    parts.join(" ")
                }
            }
            ParsedCommand::Shell { raw } => raw.clone(),
        }
    }
}

fn is_shell_metachar(ch: char) -> bool {
    matches!(ch, '|' | '&' | '<' | '>' | '^' | '%' | ';' | '(' | ')')
}

/// Parses a CLI filter command line into a direct `(program, args)` invocation
/// when possible, or [`ParsedCommand::Shell`] when shell metacharacters or
/// `cmd.exe` built-ins are present.
pub fn parse_cli_command(cmd: &str) -> Result<ParsedCommand, String> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return Err("command is empty".to_string());
    }
    if trimmed.contains('\0') {
        return Err("command contains NUL byte".to_string());
    }
    if trimmed.contains('\r') || trimmed.contains('\n') {
        return Ok(ParsedCommand::Shell {
            raw: trimmed.to_string(),
        });
    }

    let chars: Vec<char> = trimmed.chars().collect();
    let mut tokens: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut token_started = false;
    let mut in_quotes = false;
    let mut i = 0;

    while i < chars.len() {
        let ch = chars[i];
        if !in_quotes && is_shell_metachar(ch) {
            return Ok(ParsedCommand::Shell {
                raw: trimmed.to_string(),
            });
        }

        if !in_quotes && ch.is_whitespace() {
            if token_started {
                tokens.push(std::mem::take(&mut current));
                token_started = false;
            }
            i += 1;
            continue;
        }

        if ch == '\\' {
            // Match Windows CommandLineToArgvW backslash-before-quote rules so
            // paths like "C:\Program Files\tool.exe" preserve backslashes verbatim.
            let mut backslashes = 0;
            while i < chars.len() && chars[i] == '\\' {
                backslashes += 1;
                i += 1;
            }
            token_started = true;
            if i < chars.len() && chars[i] == '"' {
                for _ in 0..(backslashes / 2) {
                    current.push('\\');
                }
                if backslashes % 2 == 1 {
                    current.push('"');
                    i += 1;
                }
            } else {
                for _ in 0..backslashes {
                    current.push('\\');
                }
            }
            continue;
        }

        if ch == '"' {
            token_started = true;
            in_quotes = !in_quotes;
            i += 1;
            continue;
        }

        token_started = true;
        current.push(ch);
        i += 1;
    }

    if in_quotes {
        return Err("unterminated quote in command".to_string());
    }
    if token_started {
        tokens.push(current);
    }

    let mut iter = tokens.into_iter();
    let Some(program) = iter.next() else {
        return Err("command is empty".to_string());
    };
    if program.is_empty() {
        return Err("command is empty".to_string());
    }

    let has_path_sep = program.contains('/') || program.contains('\\') || program.contains(':');
    if !has_path_sep && CMD_BUILTINS.contains(&program.to_ascii_lowercase().as_str()) {
        return Ok(ParsedCommand::Shell {
            raw: trimmed.to_string(),
        });
    }

    let args: Vec<String> = iter.collect();
    Ok(ParsedCommand::Direct { program, args })
}

/// Normalizes a command string for secondary defense-in-depth pattern checks:
/// strips Windows `cmd.exe` caret escapes (`^`), collapses consecutive
/// whitespace into a single ASCII space, and lowercases ASCII characters.
fn normalize_for_validation(cmd: &str) -> String {
    let mut out = String::with_capacity(cmd.len());
    let mut prev_space = false;
    for ch in cmd.trim().chars() {
        if ch == '^' {
            continue;
        }
        if ch.is_whitespace() {
            if !prev_space && !out.is_empty() {
                out.push(' ');
                prev_space = true;
            }
        } else {
            out.push(ch.to_ascii_lowercase());
            prev_space = false;
        }
    }
    out
}

/// Strips ANSI CSI and OSC escape sequences from command output.
pub fn strip_ansi(input: &str) -> String {
    if !input.contains('\x1b') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b {
            if i + 1 < bytes.len() && bytes[i + 1] == b'[' {
                // CSI sequence: ESC [ ... final byte 0x40..=0x7E
                i += 2;
                while i < bytes.len() && !(0x40..=0x7E).contains(&bytes[i]) {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
                continue;
            } else if i + 1 < bytes.len() && bytes[i + 1] == b']' {
                // OSC sequence: ESC ] ... (BEL or ESC \)
                i += 2;
                while i < bytes.len() {
                    if bytes[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Secondary defense-in-depth check that rejects empty or obviously catastrophic
/// command patterns after normalizing whitespace and caret escapes.
/// Authorization is enforced by `PolicyDecisionEngine`, never by this blocklist.
pub fn validate_cli_command(cmd: &str) -> Result<(), String> {
    let trimmed = cmd.trim();
    if trimmed.is_empty() {
        return Err("command is empty".to_string());
    }
    let normalized = normalize_for_validation(trimmed);
    let blocked = [
        "format ",
        "diskpart",
        "bcdedit",
        "shutdown ",
        "clear-disk",
        "format-volume",
        "cipher /w",
        "vssadmin delete",
        "rm -rf /",
        "del /s ",
        "del /f /s",
        "rd /s ",
        "rmdir /s",
        "remove-item -recurse",
        "erase /s ",
        "reg delete",
        "net user ",
        "net localgroup ",
        "takeown ",
        "icacls ",
        "invoke-expression",
        "iex ",
        "iex(",
        "certutil -urlcache",
        "bitsadmin /transfer",
    ];
    for pat in blocked {
        if normalized.contains(pat) {
            return Err(format!("blocked dangerous command pattern: {pat}"));
        }
    }
    Ok(())
}

fn read_capped<R: Read>(mut reader: R, cap: usize) -> String {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut truncated = false;
    loop {
        match reader.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if buf.len() < cap {
                    let take = n.min(cap - buf.len());
                    buf.extend_from_slice(&chunk[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
        }
    }
    let mut text = strip_ansi(&String::from_utf8_lossy(&buf));
    if truncated {
        text.push_str("\n...[output truncated at 10 MiB]");
    }
    text
}

fn spawn_pipe_reader<R: Read + Send + 'static>(reader: R) -> Receiver<String> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let text = read_capped(reader, MAX_CLI_OUTPUT_BYTES);
        let _ = tx.send(text);
    });
    rx
}

fn collect_pipe_output(rx: Option<Receiver<String>>, deadline: Instant) -> String {
    let Some(rx) = rx else {
        return String::new();
    };
    let remaining = deadline.saturating_duration_since(Instant::now());
    rx.recv_timeout(remaining).unwrap_or_default()
}

fn run_child_process(
    mut command: Command,
    spawn_label: &str,
    input: &str,
    cancel_flag: Option<Arc<AtomicBool>>,
) -> CommandResult {
    let mut child = match command
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return CommandResult {
                output: String::new(),
                error: format!("failed to spawn {spawn_label}: {e}"),
                exit_code: 1,
            };
        }
    };

    let job_guard = ProcessJobGuard::new()
        .ok()
        .and_then(|job| job.assign(&child).ok().map(|()| job));

    if let Some(mut stdin) = child.stdin.take() {
        let input_bytes = input.as_bytes().to_vec();
        std::thread::spawn(move || {
            let _ = stdin.write_all(&input_bytes);
        });
    }

    let stdout_rx = child.stdout.take().map(spawn_pipe_reader);
    let stderr_rx = child.stderr.take().map(spawn_pipe_reader);

    let start = Instant::now();
    let mut timed_out = false;
    let mut cancelled = false;
    let exit_code = loop {
        if let Some(flag) = cancel_flag.as_ref() {
            if flag.load(Ordering::Acquire) {
                cancelled = true;
                if let Some(job) = job_guard.as_ref() {
                    job.terminate(130);
                }
                let _ = child.kill();
                let _ = child.wait();
                break 130;
            }
        }
        match child.try_wait() {
            Ok(Some(status)) => break status.code().unwrap_or(1),
            Ok(None) => {
                if start.elapsed() >= DEFAULT_TIMEOUT {
                    timed_out = true;
                    if let Some(job) = job_guard.as_ref() {
                        job.terminate(124);
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    break 124;
                }
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(_) => break 1,
        }
    };

    // Close the Job Object before draining pipes so JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    // terminates any lingering grandchild processes still holding stdout/stderr open.
    drop(job_guard);

    let drain_deadline = Instant::now() + PIPE_DRAIN_TIMEOUT;
    let output = collect_pipe_output(stdout_rx, drain_deadline);
    let mut error = collect_pipe_output(stderr_rx, drain_deadline);

    if timed_out {
        if !error.is_empty() {
            error.push('\n');
        }
        error.push_str("command timed out after 30s");
    } else if cancelled {
        if !error.is_empty() {
            error.push('\n');
        }
        error.push_str("command cancelled");
    }

    CommandResult {
        output,
        error,
        exit_code,
    }
}

/// Executes a pre-parsed command directly via `Command::new(&program).args(&args)`
/// for [`ParsedCommand::Direct`], or via `cmd.exe /d /s /c` only when
/// [`ParsedCommand::Shell`] was explicitly approved by `PolicyDecisionEngine`.
pub fn run_parsed_command(
    parsed: &ParsedCommand,
    input: &str,
    cancel_flag: Option<Arc<AtomicBool>>,
) -> CommandResult {
    let check_text = parsed.command_text();
    if let Err(reason) = validate_cli_command(&check_text) {
        return CommandResult {
            output: String::new(),
            error: reason,
            exit_code: 126,
        };
    }

    match parsed {
        ParsedCommand::Direct { program, args } => {
            let mut cmd = Command::new(program);
            cmd.args(args);
            run_child_process(cmd, program, input, cancel_flag)
        }
        ParsedCommand::Shell { raw } => {
            let mut cmd = Command::new("cmd.exe");
            cmd.raw_arg("/d /s /c").raw_arg(format!("\"{raw}\""));
            run_child_process(cmd, "cmd.exe", input, cancel_flag)
        }
    }
}

/// Emits a `cli:result` RPC event for a finished command when `sender` is present.
pub(crate) fn emit_cli_result(sender: Option<EventSender>, req_id: String, res: CommandResult) {
    if let Some(tx) = sender {
        let err_str = if res.exit_code != 0 && !res.error.is_empty() {
            res.error.clone()
        } else {
            String::new()
        };
        tx(RpcEvent {
            topic: "cli:result".to_string(),
            payload: json!({
                "reqId": req_id,
                "result": res,
                "error": err_str
            }),
        });
    }
}

/// Tracks active async `Ctrl+E` command filter runs so `cancelCommandFilter` can abort them.
#[derive(Default)]
pub struct ShellPipeManager {
    cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl ShellPipeManager {
    pub fn new() -> Self {
        Self::default()
    }

    fn spawn_with_cancel_and_guard<F>(
        &self,
        req_id: String,
        sender: Option<EventSender>,
        task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
        run: F,
    ) where
        F: FnOnce(Arc<AtomicBool>) -> CommandResult + Send + 'static,
    {
        let flag = Arc::new(AtomicBool::new(false));
        self.cancels
            .lock()
            .expect("cancels mutex")
            .insert(req_id.clone(), Arc::clone(&flag));
        let cancels = Arc::clone(&self.cancels);

        std::thread::spawn(move || {
            let _task_guard = task_guard;
            let res = run(flag);
            cancels.lock().expect("cancels mutex").remove(&req_id);
            emit_cli_result(sender, req_id, res);
        });
    }

    /// Runs an already policy-approved [`ParsedCommand`] asynchronously with an optional RAII
    /// [`crate::host_lifecycle::TaskGuardToken`] and emits `cli:result`.
    pub fn run_parsed_async_with_guard(
        &self,
        req_id: String,
        parsed: ParsedCommand,
        input: String,
        sender: Option<EventSender>,
        task_guard: Option<crate::host_lifecycle::TaskGuardToken>,
    ) {
        self.spawn_with_cancel_and_guard(req_id, sender, task_guard, move |flag| {
            run_parsed_command(&parsed, &input, Some(flag))
        });
    }

    pub fn cancel(&self, req_id: &str) -> bool {
        if let Some(flag) = self.cancels.lock().expect("cancels mutex").get(req_id) {
            flag.store(true, Ordering::Release);
            true
        } else {
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_ansi_removes_csi_and_osc_sequences() {
        assert_eq!(strip_ansi("\x1b[32mhello\x1b[0m"), "hello");
        assert_eq!(strip_ansi("a\x1b]0;title\x07b"), "ab");
        assert_eq!(strip_ansi("plain"), "plain");
    }

    #[test]
    fn validate_cli_command_blocks_empty_and_dangerous_patterns() {
        assert!(validate_cli_command("   ").is_err());
        assert!(validate_cli_command("format C:").is_err());
        assert!(validate_cli_command("format  C:").is_err());
        assert!(validate_cli_command("f^ormat C:").is_err());
        assert!(validate_cli_command("f^o^r^m^a^t\t  C:").is_err());
        assert!(validate_cli_command("findstr /n foo").is_ok());
    }

    #[test]
    fn parse_cli_command_prefers_direct_argv_and_preserves_quotes_and_unicode() {
        assert_eq!(
            parse_cli_command("findstr /i world").unwrap(),
            ParsedCommand::Direct {
                program: "findstr".to_string(),
                args: vec!["/i".to_string(), "world".to_string()],
            }
        );

        assert_eq!(
            parse_cli_command(r#""C:\Program Files\My Tool\tool.exe" --label "こんにちは 世界""#)
                .unwrap(),
            ParsedCommand::Direct {
                program: r"C:\Program Files\My Tool\tool.exe".to_string(),
                args: vec!["--label".to_string(), "こんにちは 世界".to_string()],
            }
        );

        // Semicolons or pipes inside double quotes stay direct argv arguments.
        assert_eq!(
            parse_cli_command(r#"node -e "const x = 1; console.log(x)""#).unwrap(),
            ParsedCommand::Direct {
                program: "node".to_string(),
                args: vec!["-e".to_string(), "const x = 1; console.log(x)".to_string()],
            }
        );
    }

    #[test]
    fn parse_cli_command_routes_shell_syntax_and_builtins_to_cmd() {
        for shell_cmd in [
            "echo ok",
            "findstr foo | sort",
            "findstr foo > out.txt",
            "f^ormat C:",
            "findstr a && findstr b",
        ] {
            let parsed = parse_cli_command(shell_cmd).unwrap();
            assert!(
                matches!(parsed, ParsedCommand::Shell { .. }),
                "expected Shell for `{shell_cmd}`, got {parsed:?}"
            );
            let (prog, _) = parsed.policy_target();
            assert_eq!(prog, "cmd.exe");
        }

        assert!(parse_cli_command("").is_err());
        assert!(parse_cli_command("   ").is_err());
        assert!(parse_cli_command("findstr \"unterminated").is_err());
    }

    #[test]
    fn parse_cli_command_treats_colon_paths_as_direct_not_builtins() {
        assert_eq!(
            parse_cli_command("C:echo hello").unwrap(),
            ParsedCommand::Direct {
                program: "C:echo".to_string(),
                args: vec!["hello".to_string()],
            }
        );
        assert_eq!(
            parse_cli_command("C:wsl.exe --exec echo inert").unwrap(),
            ParsedCommand::Direct {
                program: "C:wsl.exe".to_string(),
                args: vec![
                    "--exec".to_string(),
                    "echo".to_string(),
                    "inert".to_string(),
                ],
            }
        );
    }

    #[test]
    fn run_command_filter_pipes_stdin_directly() {
        let parsed = parse_cli_command("findstr /i world").expect("parse cli command");
        let res = run_parsed_command(&parsed, "hello\nworld\nbye\n", None);
        assert_eq!(res.exit_code, 0);
        assert!(res.output.trim().contains("world"));
    }

    #[test]
    fn shell_pipe_manager_async_emits_cli_result() {
        let mgr = ShellPipeManager::new();
        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        let parsed = parse_cli_command("echo ok").expect("parse cli command");
        mgr.run_parsed_async_with_guard(
            "cli-1".to_string(),
            parsed,
            String::new(),
            Some(Arc::new(move |ev| {
                let _ = tx.send(ev);
            })),
            None,
        );
        let ev = rx.recv_timeout(Duration::from_secs(3)).expect("cli:result");
        assert_eq!(ev.topic, "cli:result");
        assert_eq!(ev.payload["reqId"], "cli-1");
        assert_eq!(ev.payload["result"]["exitCode"], 0);
        assert_eq!(
            ev.payload["result"]["output"].as_str().unwrap().trim(),
            "ok"
        );
    }

    #[test]
    fn emit_cli_result_zero_exit_leaves_top_level_error_empty() {
        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        emit_cli_result(
            Some(sender),
            "req-zero".to_string(),
            CommandResult {
                output: "done".to_string(),
                error: "harmless warning on stderr".to_string(),
                exit_code: 0,
            },
        );
        let ev = rx.recv_timeout(Duration::from_secs(1)).expect("cli:result");
        assert_eq!(ev.topic, "cli:result");
        assert_eq!(ev.payload["reqId"], "req-zero");
        assert_eq!(ev.payload["result"]["output"], "done");
        assert_eq!(ev.payload["result"]["error"], "harmless warning on stderr");
        assert_eq!(ev.payload["result"]["exitCode"], 0);
        assert_eq!(ev.payload["error"], "");
    }

    #[test]
    fn emit_cli_result_nonzero_exit_with_stderr_sets_top_level_error() {
        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        emit_cli_result(
            Some(sender),
            "req-fail-stderr".to_string(),
            CommandResult {
                output: String::new(),
                error: "command failed".to_string(),
                exit_code: 2,
            },
        );
        let ev = rx.recv_timeout(Duration::from_secs(1)).expect("cli:result");
        assert_eq!(ev.topic, "cli:result");
        assert_eq!(ev.payload["reqId"], "req-fail-stderr");
        assert_eq!(ev.payload["result"]["exitCode"], 2);
        assert_eq!(ev.payload["result"]["error"], "command failed");
        assert_eq!(ev.payload["error"], "command failed");
    }

    #[test]
    fn emit_cli_result_nonzero_exit_with_empty_stderr_leaves_top_level_error_empty() {
        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        let sender: EventSender = Arc::new(move |ev| {
            let _ = tx.send(ev);
        });
        emit_cli_result(
            Some(sender),
            "req-fail-empty".to_string(),
            CommandResult {
                output: String::new(),
                error: String::new(),
                exit_code: 1,
            },
        );
        let ev = rx.recv_timeout(Duration::from_secs(1)).expect("cli:result");
        assert_eq!(ev.topic, "cli:result");
        assert_eq!(ev.payload["reqId"], "req-fail-empty");
        assert_eq!(ev.payload["result"]["exitCode"], 1);
        assert_eq!(ev.payload["result"]["error"], "");
        assert_eq!(ev.payload["error"], "");
    }

    #[test]
    fn emit_cli_result_with_none_sender_is_noop() {
        emit_cli_result(
            None,
            "req-none".to_string(),
            CommandResult {
                output: "ignored".to_string(),
                error: "err".to_string(),
                exit_code: 1,
            },
        );
    }

    #[test]
    fn shell_pipe_manager_run_parsed_async_emits_cli_result_and_cleans_up_cancel_entry() {
        let mgr = ShellPipeManager::new();
        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        let parsed = parse_cli_command("echo parsed-ok").expect("parse echo");
        mgr.run_parsed_async_with_guard(
            "cli-parsed-1".to_string(),
            parsed,
            String::new(),
            Some(Arc::new(move |ev| {
                let _ = tx.send(ev);
            })),
            None,
        );
        let ev = rx.recv_timeout(Duration::from_secs(3)).expect("cli:result");
        assert_eq!(ev.topic, "cli:result");
        assert_eq!(ev.payload["reqId"], "cli-parsed-1");
        assert_eq!(ev.payload["result"]["exitCode"], 0);
        assert_eq!(
            ev.payload["result"]["output"].as_str().unwrap().trim(),
            "parsed-ok"
        );
        assert_eq!(ev.payload["error"], "");
        assert!(!mgr.cancel("cli-parsed-1"));
        assert!(mgr.cancels.lock().expect("cancels mutex").is_empty());
    }

    #[test]
    fn collect_pipe_output_returns_empty_when_reader_exceeds_deadline() {
        let (_tx, rx) = mpsc::channel::<String>();
        let start = Instant::now();
        let out = collect_pipe_output(Some(rx), start + Duration::from_millis(50));
        assert!(out.is_empty());
        assert!(
            start.elapsed() < Duration::from_secs(1),
            "bounded pipe drain took unexpectedly long: {:?}",
            start.elapsed()
        );
    }

    #[test]
    fn shell_pipe_manager_cancel_terminates_cmd_grandchild_and_cleans_up() {
        let mgr = ShellPipeManager::new();
        let (tx, rx) = std::sync::mpsc::channel::<RpcEvent>();
        let parsed =
            parse_cli_command("echo started && ping -n 30 127.0.0.1").expect("parse shell command");
        assert!(matches!(parsed, ParsedCommand::Shell { .. }));

        mgr.run_parsed_async_with_guard(
            "cli-cancel-grandchild".to_string(),
            parsed,
            String::new(),
            Some(Arc::new(move |ev| {
                let _ = tx.send(ev);
            })),
            None,
        );

        std::thread::sleep(Duration::from_millis(300));
        assert!(mgr.cancel("cli-cancel-grandchild"));

        let ev = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("cli:result after cancelling cmd grandchild");
        assert_eq!(ev.topic, "cli:result");
        assert_eq!(ev.payload["reqId"], "cli-cancel-grandchild");
        assert_eq!(ev.payload["result"]["exitCode"], 130);
        assert!(ev.payload["result"]["error"]
            .as_str()
            .unwrap_or_default()
            .contains("command cancelled"));
        assert!(ev.payload["error"]
            .as_str()
            .unwrap_or_default()
            .contains("command cancelled"));
        assert!(!mgr.cancel("cli-cancel-grandchild"));
        assert!(mgr.cancels.lock().expect("cancels mutex").is_empty());
    }

    #[test]
    fn run_parsed_command_reaps_detached_grandchild_on_exit() {
        let parsed = parse_cli_command(r#"start "" /b ping -n 30 127.0.0.1 && echo done"#)
            .expect("parse detached grandchild command");
        assert!(matches!(parsed, ParsedCommand::Shell { .. }));

        let start = Instant::now();
        let res = run_parsed_command(&parsed, "", None);
        assert!(
            start.elapsed() < Duration::from_secs(5),
            "detached grandchild blocked teardown for {:?}",
            start.elapsed()
        );
        assert_eq!(res.exit_code, 0);
        assert!(res.output.contains("done"));
    }
}
