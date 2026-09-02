//! The only module that touches the `claude` binary. Everything version- and
//! flag-specific lives here so a CLI change is one file to fix.

use std::process::Stdio;
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, Command};

/// Flags verified against the CLI:
/// - `--tools ""`            remove Claude Code's own tools (--restricted is NOT
///                           enough; Bash/WebFetch survive it)
/// - `--system-prompt`       replace the ~6600-token agent persona
/// - `--setting-sources ''`  ignore user hooks/plugins (8.9s -> 4.2s cold start)
/// - `--strict-mcp-config`   no MCP servers, so no grandchild processes
pub fn spawn(prompt: &str, model: &str, system_prompt: &str, cwd: &str) -> std::io::Result<Child> {
    let mut cmd = Command::new("claude");
    cmd.args(["-p", "--tools", "", "--model", model])
        .args(["--system-prompt", system_prompt])
        .args(["--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands"])
        .args(["--output-format", "stream-json", "--verbose", "--include-partial-messages"])
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let _ = prompt;
    cmd.spawn()
}

/// Write the prompt and CLOSE stdin. Without the close the CLI waits for
/// interactive input when auth has expired, and the request hangs forever.
pub async fn feed(child: &mut Child, prompt: &str) -> std::io::Result<()> {
    let mut stdin = child.stdin.take().expect("stdin piped");
    stdin.write_all(prompt.as_bytes()).await?;
    stdin.shutdown().await
}
