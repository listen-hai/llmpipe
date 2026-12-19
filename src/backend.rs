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
        state: &State,
    ) -> std::io::Result<(Child, String)> {
        match self {
            Backend::Claude => cli::spawn(model, messages, tools, &state.cwd),
            Backend::Codex => {
                let home = state.codex_home.as_deref().ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::NotFound, "codex is not installed")
                })?;
                codex::spawn(model, messages, tools, home, &state.cwd)
            }
        }
    }

    /// Translate one stdout line. Most lines say nothing the client needs.
    pub fn parse(self, line: &Value) -> Vec<Out> {
        match self {
            Backend::Claude => cli::parse(line),
            Backend::Codex => codex::parse(line),
        }
    }
}

/// Kill the CLI and everything it started. A refused CLI may already have
/// launched the command it announced, as a grandchild that `kill_on_drop`
/// would leave running; codex runs as its own process-group leader, so killing
/// the group takes that command with it.
pub fn kill_tree(child: &mut Child) {
    if let Some(pid) = child.id() {
        // SAFETY: killpg only sends a signal; a stale or foreign pgid fails with ESRCH/EPERM.
        unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
    }
    let _ = child.start_kill();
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
