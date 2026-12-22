//! The seam between a CLI and the OpenAI layer. Each backend turns a request
//! into a running process and its stdout lines into `Out`, and `openai.rs`
//! reads only `Out`, so its stream and collect loops never learn which CLI is
//! behind them.

use crate::{agy, cli, codex, route::Backend, State};
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::Child;

/// Discovered model metadata advertised by `/v1/models`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelInfo {
    pub id: String,
    pub context_length: Option<u64>,
}

/// One thing a CLI said, in the terms the OpenAI layer needs.
#[derive(Debug, PartialEq)]
pub enum Out {
    /// Assistant text, whole or a fragment.
    Text(String),
    /// Already OpenAI-shaped: `{prompt_tokens, completion_tokens, total_tokens}`.
    Usage(Value),
    /// claude's `unifiedWindows` JSON; codex emits none.
    Quota(String),
    /// Terminal success.
    Done,
    /// Terminal failure the CLI reported.
    Failed(String),
    /// The CLI tried to act (an item type outside its allowlist). Fatal.
    Refused(String),
}

impl Backend {
    /// Start the CLI for this request. Returns the child and the prompt to feed
    /// it on stdin.
    pub fn spawn(
        self,
        model: &str,
        raw_messages: &[Value],
        prepared: &crate::multimodal::Prepared,
        tools: &[Value],
        effort: Option<&str>,
        state: &State,
    ) -> std::io::Result<(Proc, String)> {
        match self {
            Backend::Claude => {
                let (child, prompt, sid_guard) = cli::spawn(model, raw_messages, prepared, tools, effort, &state.cwd)?;
                Ok((Proc::new(child, None).with_claude_sid(sid_guard), prompt))
            }
            Backend::Codex => {
                let env = state.codex.as_ref().ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::NotFound, "codex is not installed")
                })?;
                codex::spawn(model, raw_messages, prepared, tools, effort, env, &state.cwd)
            }
            Backend::Agy => {
                let env = state.agy.as_ref().ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::NotFound, "agy is not installed")
                })?;
                agy::spawn(model, raw_messages, prepared, tools, effort, env, &state.cwd)
            }
        }
    }

    /// Translate one stdout line. Most lines say nothing the client needs.
    pub fn parse(self, line: &Value) -> Vec<Out> {
        match self {
            Backend::Claude => cli::parse(line),
            Backend::Codex => codex::parse(line),
            Backend::Agy => agy::parse(line),
        }
    }
}

/// A running CLI, as its own process-group leader. Every exit path ends in
/// `Drop` — a finished turn, a timeout, a client that hung up mid-stream, a
/// refusal — and there its whole group is killed, whether or not the CLI itself
/// has exited, so nothing it launched outlives the request. `kill_on_drop`
/// alone reaches only the CLI itself.
pub struct Proc {
    pub child: Child,
    lease: Option<crate::session::Lease>,
    claude_sid: Option<crate::session::ClaudeSidGuard>,
    _temp_dir: Option<crate::multimodal::TempDir>,
}

impl Proc {
    pub fn new(child: Child, lease: Option<crate::session::Lease>) -> Self {
        Self { child, lease, claude_sid: None, _temp_dir: None }
    }

    /// Hold an in-flight Claude session ID reservation until the child's process
    /// group has been torn down in `Drop`.
    pub fn with_claude_sid(mut self, guard: crate::session::ClaudeSidGuard) -> Self {
        self.claude_sid = Some(guard);
        self
    }

    /// Attach a per-request temp directory that is deleted on drop (after
    /// `Proc::drop` has killed the child's process group).
    pub fn with_temp_dir(mut self, dir: crate::multimodal::TempDir) -> Self {
        self._temp_dir = Some(dir);
        self
    }

    /// Extract backend session metadata (e.g. codex thread id, agy conversation id) for the active lease.
    pub fn observe(&mut self, backend: Backend, v: &Value) {
        let Some(lease) = self.lease.as_mut() else {
            return;
        };
        match backend {
            Backend::Codex => {
                if v.get("type").and_then(Value::as_str) == Some("thread.started") {
                    if let Some(tid) = v.get("thread_id").and_then(Value::as_str) {
                        lease.observe(tid);
                    }
                }
            }
            Backend::Agy => {
                if v.get("event").and_then(Value::as_str) == Some("init") {
                    if let Some(cid) = v.get("conversation_id").and_then(Value::as_str) {
                        lease.observe(cid);
                    }
                }
            }
            Backend::Claude => {}
        }
    }

    /// Commit the session lease after a clean terminal completion.
    pub fn commit_session(&mut self, assistant_msg: Option<&Value>) {
        if let Some(lease) = self.lease.as_mut() {
            lease.commit(assistant_msg);
        }
        if let Some(claude_sid) = self.claude_sid.as_mut() {
            claude_sid.commit(assistant_msg);
        }
    }

    /// Kill the group now. A refused CLI may already have launched the command
    /// it announced, as a grandchild.
    ///
    /// Signalled in rounds: a process the CLI is forking at the instant of the
    /// first signal can miss it (measured on macOS: an orphaned grandchild left
    /// in the group). Until the leader is reaped its pid, and so this pgid,
    /// cannot be reused, so the later rounds cannot hit anything else. Blocks
    /// ~10ms; only refusals, timeouts and hang-ups pay it.
    pub fn kill(&mut self) {
        if let Some(pid) = self.child.id() {
            for _ in 0..5 {
                // SAFETY: killpg only sends a signal; an empty group fails with ESRCH.
                unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
        }
        let _ = self.child.start_kill();
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        // Signal before anything reaps the leader (and before `lease` drops).
        // `try_wait` here would free its pid, the only safe handle on the group,
        // and a command it backgrounded before exiting would outlive the request.
        // Nothing in llmpipe waits on the child, so `id()` stays Some until this drop.
        let Some(pid) = self.child.id() else { return };
        if leader_exited(pid) {
            // A dead leader forks nothing more, so one signal reaches what it left.
            // SAFETY: as in `kill`; the unreaped zombie keeps the pgid ours.
            unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
        } else {
            self.kill();
        }
    }
}

/// Whether `pid` has exited, without reaping it. Unknown counts as running, so
/// an error takes the full kill.
fn leader_exited(pid: u32) -> bool {
    // SAFETY: waitid writes only into `info`; WNOWAIT leaves the child unreaped.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let r = unsafe {
        libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT)
    };
    r == 0 && info.si_pid != 0
}

/// Write the prompt, then drop stdin to close it. Without the close a CLI
/// waits for interactive input when auth has expired and the request hangs
/// forever. (`shutdown()` is a no-op on a unix pipe; dropping the handle is what
/// actually closes it.)
pub async fn feed(child: &mut Child, prompt: &str) -> std::io::Result<()> {
    let mut stdin = child.stdin.take().expect("stdin piped");
    stdin.write_all(prompt.as_bytes()).await?;
    stdin.shutdown().await
}
