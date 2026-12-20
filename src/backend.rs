//! The seam between a CLI and the OpenAI layer. Each backend turns a request
//! into a running process and its stdout lines into `Out`, and `openai.rs`
//! reads only `Out`, so its stream and collect loops never learn which CLI is
//! behind them.

use crate::{cli, codex, route::Backend, State};
use serde_json::Value;
use tokio::io::AsyncWriteExt;
use tokio::process::Child;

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
        messages: &[Value],
        tools: &[Value],
        effort: Option<&str>,
        state: &State,
    ) -> std::io::Result<(Proc, String)> {
        let (child, prompt) = match self {
            Backend::Claude => cli::spawn(model, messages, tools, effort, &state.cwd),
            Backend::Codex => {
                let env = state.codex.as_ref().ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::NotFound, "codex is not installed")
                })?;
                codex::spawn(model, messages, tools, effort, env, &state.cwd)
            }
        }?;
        Ok((Proc(child), prompt))
    }

    /// Translate one stdout line. Most lines say nothing the client needs.
    pub fn parse(self, line: &Value) -> Vec<Out> {
        match self {
            Backend::Claude => cli::parse(line),
            Backend::Codex => codex::parse(line),
        }
    }
}

/// A running CLI, as its own process-group leader. Every exit path ends in
/// `Drop` — a finished turn, a timeout, a client that hung up mid-stream, a
/// refusal — and there its whole group is killed, whether or not the CLI itself
/// has exited, so nothing it launched outlives the request. `kill_on_drop`
/// alone reaches only the CLI itself.
pub struct Proc(pub Child);

impl Proc {
    /// Kill the group now. A refused CLI may already have launched the command
    /// it announced, as a grandchild.
    ///
    /// Signalled in rounds: a process the CLI is forking at the instant of the
    /// first signal can miss it (measured on macOS: an orphaned grandchild left
    /// in the group). Until the leader is reaped its pid, and so this pgid,
    /// cannot be reused, so the later rounds cannot hit anything else. Blocks
    /// ~10ms; only refusals, timeouts and hang-ups pay it.
    pub fn kill(&mut self) {
        if let Some(pid) = self.0.id() {
            for _ in 0..5 {
                // SAFETY: killpg only sends a signal; an empty group fails with ESRCH.
                unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
        }
        let _ = self.0.start_kill();
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        // Signal before anything reaps the leader. `try_wait` here would free its
        // pid, the only safe handle on the group, and a command it backgrounded
        // before exiting would outlive the request. Nothing in llmpipe waits on
        // the child, so `id()` stays Some until this drop.
        let Some(pid) = self.0.id() else { return };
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
