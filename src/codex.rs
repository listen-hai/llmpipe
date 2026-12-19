//! The only module that touches the `codex` binary. Measured on codex-cli
//! 0.153.0.
//!
//! codex is wrapped as a model, like claude: a framing file replaces its agent
//! persona, its tool and agent features are disabled, and the sandbox is
//! read-only. None of that is the guarantee. The guarantee is `parse`: any item
//! that is not text or reasoning is refused and the process killed, so a
//! feature a future version adds or re-enables fails closed instead of acting.

use crate::backend::Out;
use serde_json::{json, Value};
use std::process::Stdio;
use tokio::process::{Child, Command};

/// Features turned off with `--disable`. Each is a tool or agent behavior on by
/// default. `code_mode_host` is deliberately absent: disabling it emits a
/// spurious `error` item before the turn.
const DISABLED: &[&str] = &[
    "apps", "browser_use", "browser_use_external", "browser_use_full_cdp_access",
    "computer_use", "goals", "hooks", "image_generation", "in_app_browser",
    "in_app_local_automation", "mentions_v2", "multi_agent", "personality",
    "plugins", "plugin_sharing", "remote_plugin", "shell_snapshot", "shell_tool",
    "skill_mcp_dependency_install", "skill_search", "sleep_tool",
    "tool_call_mcp_elicitation", "tool_suggest", "unified_exec", "view_image",
    "workspace_dependencies",
];

/// Item types a model-only turn produces. Anything else (command_execution,
/// file_change, mcp_tool_call, web_search, todo_list, ...) is the agent acting.
const ALLOWED_ITEMS: &[&str] = &["agent_message", "reasoning", "error"];

/// Config overrides that strip what codex adds to every prompt beyond our
/// framing. Measured on 0.153.0 with "Say OK.": 6,191 -> 4,722 input tokens.
/// The two hint texts are the only way found to drop the `<multi_agent_role>`
/// block; `--disable multi_agent` leaves it in place.
const TRIM: &[&str] = &[
    "skills.include_instructions=false",
    "include_permissions_instructions=false",
    "include_collaboration_mode_instructions=false",
    "include_environment_context=false",
    "include_apps_instructions=false",
    "features.multi_agent_v2.root_agent_usage_hint_text=\"\"",
    "features.multi_agent_v2.multi_agent_mode_hint_text=\"\"",
];

/// Write the framing file and check the binary runs. `Some(path)` of the
/// framing when codex is usable. codex runs with its own login and home
/// (`~/.codex`, or `CODEX_HOME`); `--ignore-user-config` and `TRIM` keep that
/// home's config and skills out of the prompt, and nothing is written there.
/// Rewritten every start to stay in step with `transcript::SYSTEM_PROMPT`.
pub async fn probe() -> Option<String> {
    let dir = format!("{}/.llmpipe", std::env::var("HOME").unwrap_or_default());
    let framing = format!("{dir}/codex-framing.md");
    let ready = std::fs::create_dir_all(&dir)
        .and_then(|_| std::fs::write(&framing, crate::transcript::SYSTEM_PROMPT));
    if let Err(e) = ready {
        eprintln!("cannot write {framing}: {e}; codex/ models disabled");
        return None;
    }
    match Command::new("codex").arg("--version").output().await {
        Ok(o) if o.status.success() => {
            println!("{}", String::from_utf8_lossy(&o.stdout).trim());
            Some(framing)
        }
        Ok(o) => {
            eprintln!("`codex --version` failed: {}; codex/ models disabled", String::from_utf8_lossy(&o.stderr).trim());
            None
        }
        Err(e) => {
            println!("codex not runnable ({e}); codex/ models disabled");
            None
        }
    }
}

/// Always a fresh full replay: no session reuse yet.
pub fn spawn(
    model: &str,
    messages: &[Value],
    tools: &[Value],
    framing: &str,
    cwd: &str,
) -> std::io::Result<(Child, String)> {
    let mut cmd = Command::new("codex");
    cmd.args(["exec", "--json", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check"])
        .args(["--sandbox", "read-only"])
        .arg("-c")
        .arg(format!("model_instructions_file={framing}"));
    for kv in TRIM {
        cmd.args(["-c", kv]);
    }
    for f in DISABLED {
        cmd.args(["--disable", f]);
    }
    if !model.is_empty() {
        cmd.args(["-m", model]);
    }
    cmd.current_dir(cwd)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    Ok((cmd.spawn()?, crate::transcript::build(messages, tools)))
}

/// codex exits 0 even when the turn failed; the terminal event is the only
/// signal.
pub fn parse(v: &Value) -> Vec<Out> {
    let s = |p: &str| v.pointer(p).and_then(Value::as_str);
    match s("/type") {
        Some("item.started" | "item.updated" | "item.completed") => {
            let kind = s("/item/type").unwrap_or("");
            if !ALLOWED_ITEMS.contains(&kind) {
                return vec![Out::Refused(kind.to_string())];
            }
            match kind {
                "agent_message" if s("/type") == Some("item.completed") => {
                    s("/item/text").map(|t| vec![Out::Text(t.to_string())]).unwrap_or_default()
                }
                "error" => {
                    eprintln!("[codex] {}", s("/item/message").unwrap_or(""));
                    vec![]
                }
                _ => vec![],
            }
        }
        Some("turn.completed") => {
            // cached_input_tokens is a subset of input_tokens, not an addition.
            let n = |k: &str| v.pointer(&format!("/usage/{k}")).and_then(Value::as_u64).unwrap_or(0);
            let (p, c) = (n("input_tokens"), n("output_tokens"));
            vec![
                Out::Usage(json!({"prompt_tokens": p, "completion_tokens": c, "total_tokens": p + c})),
                Out::Done,
            ]
        }
        Some("turn.failed") => vec![Out::Failed(s("/error/message").unwrap_or("codex turn failed").to_string())],
        // Transient: codex retries on its own and ends in turn.completed or turn.failed.
        Some("error") => {
            eprintln!("[codex] {}", s("/message").unwrap_or(""));
            vec![]
        }
        Some("thread.started" | "turn.started") => vec![],
        // Deny by default here too: an event type this version never sent may
        // be a new way to act, and the item allowlist would never see it.
        other => vec![Out::Refused(format!("event {}", other.unwrap_or("<untyped>")))],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(line: &str) -> Vec<Out> {
        parse(&serde_json::from_str(line).unwrap())
    }

    /// Real lines from codex-cli 0.153.0.
    #[test]
    fn a_plain_turn() {
        assert_eq!(p(r#"{"type":"thread.started","thread_id":"01a28c98-0000"}"#), vec![]);
        assert_eq!(p(r#"{"type":"turn.started"}"#), vec![]);
        assert_eq!(
            p(r#"{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"OK"}}"#),
            vec![Out::Text("OK".into())]
        );
        assert_eq!(
            p(r#"{"type":"turn.completed","usage":{"input_tokens":9818,"cached_input_tokens":7424,"cache_write_input_tokens":0,"output_tokens":2003,"reasoning_output_tokens":25}}"#),
            vec![
                Out::Usage(json!({"prompt_tokens": 9818, "completion_tokens": 2003, "total_tokens": 11821})),
                Out::Done,
            ]
        );
    }

    #[test]
    fn errors_that_are_not_terminal_say_nothing() {
        assert_eq!(p(r#"{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Model metadata for `x` not found. Defaulting to fallback metadata..."}}"#), vec![]);
        assert_eq!(p(r#"{"type":"error","message":"Reconnecting... 3/5 (unexpected status 401 Unauthorized: ...)"}"#), vec![]);
        assert_eq!(p(r#"{"type":"item.completed","item":{"id":"item_1","type":"reasoning","text":"thinking"}}"#), vec![]);
    }

    #[test]
    fn a_failed_turn_is_terminal() {
        assert_eq!(
            p(r#"{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, ..."}}"#),
            vec![Out::Failed("unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, ...".into())]
        );
    }

    /// The fail-closed guarantee: the agent acting is refused at the first sign.
    #[test]
    fn any_action_item_is_refused() {
        assert_eq!(
            p(r#"{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"ls","status":"in_progress"}}"#),
            vec![Out::Refused("command_execution".into())]
        );
        for kind in ["file_change", "mcp_tool_call", "web_search", "todo_list", "something_new"] {
            let line = format!(r#"{{"type":"item.completed","item":{{"id":"i","type":"{kind}"}}}}"#);
            assert_eq!(p(&line), vec![Out::Refused(kind.into())], "{kind}");
        }
    }

    /// An event type 0.153.0 never sent is refused, not skipped.
    #[test]
    fn unknown_event_types_are_refused() {
        assert_eq!(p(r#"{"type":"exec.requested","command":"ls"}"#), vec![Out::Refused("event exec.requested".into())]);
        assert_eq!(p(r#"{"command":"ls"}"#), vec![Out::Refused("event <untyped>".into())]);
    }
}
