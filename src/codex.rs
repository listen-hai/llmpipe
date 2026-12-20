//! The only module that touches the `codex` binary. Measured on codex-cli
//! 0.179.0.
//!
//! codex is wrapped as a model, like claude: a framing file replaces its agent
//! persona, its tool and agent features are disabled, a trimmed model catalog
//! strips built-in tool metadata, and the sandbox is read-only. None of that is
//! the guarantee. The guarantee is `parse`: any item that is not text or
//! reasoning is refused and the process killed, so a feature a future version
//! adds or re-enables fails closed instead of acting.

use crate::backend::{Out, Proc};
use crate::session::ThreadCache;
use serde_json::{json, Value};
use std::path::Path;
use std::process::{Output, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// Resolved isolated environment for spawning `codex`.
pub struct CodexEnv {
    pub home: String,
    pub framing: String,
    pub catalog: Option<String>,
    pub sessions: Arc<ThreadCache>,
}

/// Isolated `CODEX_HOME`: `LLMPIPE_CODEX_HOME` if non-empty, else `~/.llmpipe/codex`.
/// Resolved to an absolute path so framing, catalog, and `CODEX_HOME` stay valid
/// after `spawn()` changes the child's working directory.
pub fn home() -> String {
    let raw = std::env::var("LLMPIPE_CODEX_HOME")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| format!("{}/.llmpipe/codex", std::env::var("HOME").unwrap_or_default()));
    let path = Path::new(&raw);
    if path.is_absolute() {
        raw
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(path).to_string_lossy().into_owned()
    } else {
        raw
    }
}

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
/// framing. Together with the trimmed model catalog, cuts fixed overhead to
/// ~1.7K input tokens on codex-cli 0.179.0 (`gpt-6.2-sol`).
const TRIM: &[&str] = &[
    "skills.include_instructions=false",
    "include_permissions_instructions=false",
    "include_collaboration_mode_instructions=false",
    "include_environment_context=false",
    "include_apps_instructions=false",
    "features.multi_agent_v2.root_agent_usage_hint_text=\"\"",
    "features.multi_agent_v2.multi_agent_mode_hint_text=\"\"",
];

/// Strip built-in tool metadata from `codex debug models` JSON so codex does
/// not inject agent tool definitions into every prompt.
pub fn trim_catalog(raw: &str) -> Option<String> {
    let mut v: Value = serde_json::from_str(raw).ok()?;
    let models = v.get_mut("models")?.as_array_mut()?;
    for m in models {
        let obj = m.as_object_mut()?;
        obj.insert("tool_mode".into(), json!("direct"));
        obj.insert("shell_type".into(), json!("disabled"));
        obj.insert("supports_search_tool".into(), json!(false));
        obj.insert("experimental_supported_tools".into(), json!([]));
        obj.remove("multi_agent_version");
        obj.remove("apply_patch_tool_type");
        obj.remove("web_search_tool_type");
    }
    serde_json::to_string(&v).ok()
}

/// Run a bounded startup probe command in its own process group so a hung
/// `codex` (and anything it spawned) is killed on timeout.
async fn run_probe_cmd(home: &str, args: &[&str]) -> std::io::Result<Output> {
    let mut proc = Proc::new(
        Command::new("codex")
            .env("CODEX_HOME", home)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()?,
        None,
    );
    let mut out = proc.child.stdout.take().expect("stdout piped");
    let mut err = proc.child.stderr.take().expect("stderr piped");
    let fut = async {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let out_fut = out.read_to_end(&mut stdout);
        let err_fut = err.read_to_end(&mut stderr);
        tokio::try_join!(out_fut, err_fut)?;
        let status = proc.child.wait().await?;
        Ok(Output { status, stdout, stderr })
    };
    tokio::time::timeout(Duration::from_secs(10), fut)
        .await
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::TimedOut, "timed out after 10s"))?
}

/// Prepare the isolated `CODEX_HOME`, write the framing file, check that the
/// binary runs, and build a trimmed model catalog when possible.
pub async fn probe() -> Option<CodexEnv> {
    let home = home();
    let framing = format!("{home}/llmpipe-framing.md");
    let ready = std::fs::create_dir_all(&home)
        .and_then(|_| std::fs::write(&framing, crate::transcript::SYSTEM_PROMPT));
    if let Err(e) = ready {
        eprintln!("cannot write {framing}: {e}; codex/ models disabled");
        return None;
    }
    match run_probe_cmd(&home, &["--version"]).await {
        Ok(o) if o.status.success() => {
            println!("{}", String::from_utf8_lossy(&o.stdout).trim());
        }
        Ok(o) => {
            eprintln!("`codex --version` failed: {}; codex/ models disabled", String::from_utf8_lossy(&o.stderr).trim());
            return None;
        }
        Err(e) => {
            println!("codex not runnable ({e}); codex/ models disabled");
            return None;
        }
    }
    let catalog = match run_probe_cmd(&home, &["debug", "models"]).await {
        Ok(o) if o.status.success() => {
            let raw = String::from_utf8_lossy(&o.stdout);
            match trim_catalog(&raw) {
                Some(trimmed) => {
                    let path = format!("{home}/llmpipe-catalog.json");
                    match std::fs::write(&path, trimmed) {
                        Ok(()) => Some(path),
                        Err(e) => {
                            eprintln!("warning: cannot write {path}: {e}; continuing without trimmed catalog");
                            None
                        }
                    }
                }
                None => {
                    eprintln!("warning: cannot parse `codex debug models` output; continuing without trimmed catalog");
                    None
                }
            }
        }
        Ok(o) => {
            eprintln!(
                "warning: `codex debug models` failed: {}; continuing without trimmed catalog",
                String::from_utf8_lossy(&o.stderr).trim()
            );
            None
        }
        Err(e) => {
            eprintln!("warning: `codex debug models` failed ({e}); continuing without trimmed catalog");
            None
        }
    };
    Some(CodexEnv { home, framing, catalog, sessions: Arc::new(ThreadCache::new()) })
}

/// Spawn `codex`, resuming an idle cached thread when a prefix matches or
/// starting a fresh persisted thread otherwise.
pub fn spawn(
    model: &str,
    raw_messages: &[Value],
    prepared: &crate::multimodal::Prepared,
    tools: &[Value],
    effort: Option<&str>,
    env: &CodexEnv,
    cwd: &str,
) -> std::io::Result<(Proc, String)> {
    let model_key = format!("codex/{model}#{}", effort.unwrap_or(""));
    let checkout = env
        .sessions
        .checkout_rendered(raw_messages, &prepared.messages, tools, &model_key);

    let mut cmd = Command::new("codex");
    cmd.env("CODEX_HOME", &env.home);
    if checkout.resume_id.is_some() {
        cmd.args(["exec", "resume", "--json", "--skip-git-repo-check"])
            .args(["-c", "sandbox_mode=read-only"]);
    } else {
        cmd.args(["exec", "--json", "--ignore-user-config", "--skip-git-repo-check"])
            .args(["--sandbox", "read-only"]);
    }
    cmd.args(["-c", "approval_policy=\"never\""])
        .arg("-c")
        .arg(format!("model_instructions_file={}", env.framing));
    if let Some(cat) = &env.catalog {
        cmd.arg("-c").arg(format!("model_catalog_json={cat}"));
    }
    if let Some(e) = effort {
        cmd.arg("-c").arg(format!("model_reasoning_effort={e}"));
    }
    for kv in TRIM {
        cmd.args(["-c", kv]);
    }
    for f in DISABLED {
        cmd.args(["--disable", f]);
    }
    if !model.is_empty() {
        cmd.args(["-m", model]);
    }
    let images: Vec<_> = prepared
        .images
        .iter()
        .filter(|(idx, _)| *idx >= checkout.start_idx)
        .map(|(_, img)| img)
        .collect();
    let temp_dir = if images.is_empty() {
        None
    } else {
        let dir = crate::multimodal::TempDir::new()?;
        for (i, img) in images.iter().enumerate() {
            let path = dir.write_file(&format!("img_{i}.{}", img.ext), &img.bytes)?;
            cmd.arg("-i").arg(path);
        }
        Some(dir)
    };
    if let Some(tid) = checkout.resume_id {
        cmd.args([tid.as_str(), "-"]);
    }
    cmd.current_dir(cwd)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut proc = Proc::new(cmd.spawn()?, Some(checkout.lease));
    if let Some(dir) = temp_dir {
        proc = proc.with_temp_dir(dir);
    }
    Ok((proc, checkout.prompt))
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

    #[test]
    fn trim_catalog_strips_tool_metadata_and_keeps_other_fields() {
        let raw = r#"{
            "models": [
                {
                    "slug": "gpt-6.2-sol",
                    "tool_mode": "agent",
                    "shell_type": "shell_command",
                    "supports_search_tool": true,
                    "experimental_supported_tools": ["grep", "edit"],
                    "multi_agent_version": "v2",
                    "apply_patch_tool_type": "freeform",
                    "web_search_tool_type": "live"
                },
                {
                    "slug": "gpt-5.6-luna"
                }
            ]
        }"#;
        let out = trim_catalog(raw).expect("valid catalog");
        let parsed: Value = serde_json::from_str(&out).unwrap();
        let models = parsed["models"].as_array().unwrap();
        assert_eq!(models.len(), 2);
        for m in models {
            assert_eq!(m["tool_mode"], "direct");
            assert_eq!(m["shell_type"], "disabled");
            assert_eq!(m["supports_search_tool"], false);
            assert_eq!(m["experimental_supported_tools"], json!([]));
            assert!(m.get("multi_agent_version").is_none());
            assert!(m.get("apply_patch_tool_type").is_none());
            assert!(m.get("web_search_tool_type").is_none());
        }
        assert_eq!(models[0]["slug"], "gpt-6.2-sol");
        assert_eq!(models[1]["slug"], "gpt-5.6-luna");
    }

    #[test]
    fn trim_catalog_rejects_invalid_or_malformed_json() {
        assert!(trim_catalog("not json").is_none());
        assert!(trim_catalog("{}").is_none());
        assert!(trim_catalog(r#"{"models": "not-an-array"}"#).is_none());
        assert!(trim_catalog(r#"{"models": [null]}"#).is_none());
    }
}
