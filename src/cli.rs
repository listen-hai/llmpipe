//! The only module that touches the `claude` binary. Everything version- and
//! flag-specific lives here so a CLI change is one file to fix.

use std::process::Stdio;
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, Command};

/// Flags verified against the CLI:
///
/// - `--tools ""` removes Claude Code's own tools. `--restricted` is not enough;
///   Bash and WebFetch survive it.
/// - `--system-prompt` replaces the ~6600-token agent persona.
/// - `--setting-sources ''` ignores user hooks and plugins (8.9s -> 4.2s cold
///   start).
/// - `--strict-mcp-config` means no MCP servers, so no grandchild processes.
///
/// `plan` decides whether this is a fresh session or a fork of a warm one.
/// Forking (rather than a bare `--resume`) is what makes concurrency safe: two
/// processes resuming one id interleave into a single transcript and get a
/// synthetic "Continue from where you left off." turn injected, silently.
/// Every `claude` this process runs. Its own config dir keeps the CLI's state
/// and credentials out of ~/.claude; auth is `CLAUDE_CODE_OAUTH_TOKEN`,
/// inherited from the environment (the plist, for the daemon).
pub fn command() -> Command {
    let mut cmd = Command::new("claude");
    cmd.env("CLAUDE_CONFIG_DIR", crate::session::config_dir());
    cmd
}

pub fn spawn(
    plan: &crate::session::Plan,
    model: &str,
    system_prompt: &str,
    cwd: &str,
) -> std::io::Result<Child> {
    use crate::session::Plan;
    let mut cmd = command();
    match plan {
        Plan::Fresh { sid, .. } => {
            cmd.args(["--session-id", sid]);
        }
        Plan::Fork { parent, sid, .. } => {
            // --session-id is honored alongside --fork-session, which is what
            // lets the id be the prefix hash instead of a mutable mapping.
            cmd.args(["--resume", parent, "--fork-session", "--session-id", sid]);
        }
    }
    cmd.args(["-p", "--tools", "", "--model", model])
        .args(["--system-prompt", system_prompt])
        .args(["--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands"])
        .args(["--output-format", "stream-json", "--verbose", "--include-partial-messages"])
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    cmd.spawn()
}

/// Write the prompt, then drop stdin to close it. Without the close the CLI
/// waits for interactive input when auth has expired and the request hangs
/// forever. (`shutdown()` is a no-op on a unix pipe; dropping the handle is what
/// actually closes it.)
pub async fn feed(child: &mut Child, prompt: &str) -> std::io::Result<()> {
    let mut stdin = child.stdin.take().expect("stdin piped");
    stdin.write_all(prompt.as_bytes()).await?;
    stdin.shutdown().await
}
