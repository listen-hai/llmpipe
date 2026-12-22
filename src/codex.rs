//! The only module that touches the `codex` binary. Measured on codex-cli
//! 0.179.0.
//!
//! codex is wrapped as a model, like claude: a framing file replaces its agent
//! persona, its tool and agent features are disabled, a trimmed model catalog
//! strips built-in tool metadata, and the sandbox is read-only. None of that is
//! the guarantee. The guarantee is `parse`: any item that is not text or
//! reasoning is refused and the process killed, so a feature a future version
//! adds or re-enables fails closed instead of acting.

use crate::backend::{ModelInfo, Out, Proc};
use crate::session::ThreadCache;
use serde_json::{json, Value};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// Resolved isolated environment for spawning `codex`.
pub struct CodexEnv {
    pub home: String,
    pub framing: String,
    pub catalog: Option<String>,
    pub models: Vec<ModelInfo>,
    pub sessions: Arc<ThreadCache>,
}

fn resolve_home(raw: Option<String>, default_root: &str, user_home: &str) -> String {
    let raw = raw
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| format!("{default_root}/codex"));
    let expanded = if let Some(rest) = raw.strip_prefix("~/") {
        PathBuf::from(user_home).join(rest)
    } else if raw == "~" {
        PathBuf::from(user_home)
    } else {
        PathBuf::from(&raw)
    };
    if expanded.is_absolute() {
        expanded.to_string_lossy().into_owned()
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(expanded).to_string_lossy().into_owned()
    } else {
        expanded.to_string_lossy().into_owned()
    }
}

/// Isolated `CODEX_HOME`: `LLMPIPE_CODEX_HOME` if non-empty, else `{LLMPIPE_HOME}/codex`.
/// Expands leading `~/` and resolves to an absolute path so framing, catalog,
/// and `CODEX_HOME` stay valid after `spawn()` changes the child's working directory.
pub fn home() -> String {
    let user_home = std::env::var("HOME").unwrap_or_default();
    let data_dir = crate::service::data_dir();
    resolve_home(std::env::var("LLMPIPE_CODEX_HOME").ok(), &data_dir, &user_home)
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

/// Extract advertised model entries (`codex/<slug>`, `context_window`) from
/// `codex debug models` JSON. Skips hidden or non-API entries and deduplicates
/// by id while preserving order.
pub fn parse_models(raw: &str) -> Vec<ModelInfo> {
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return Vec::new();
    };
    let Some(models) = v.get("models").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for m in models {
        if m.get("visibility").and_then(Value::as_str) == Some("hide") {
            continue;
        }
        if m.get("supported_in_api").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        let Some(slug) = m
            .get("slug")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.chars().any(char::is_whitespace))
        else {
            continue;
        };
        let id = if slug.starts_with("codex/") {
            slug.to_string()
        } else {
            format!("codex/{slug}")
        };
        if !seen.insert(id.clone()) {
            continue;
        }
        let context_length = m.get("context_window").and_then(Value::as_u64);
        out.push(ModelInfo { id, context_length });
    }
    out
}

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
    let res = tokio::time::timeout(Duration::from_secs(10), async {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        let out_fut = out.read_to_end(&mut stdout);
        let err_fut = err.read_to_end(&mut stderr);
        tokio::try_join!(out_fut, err_fut)?;
        let status = proc.child.wait().await?;
        Ok::<Output, std::io::Error>(Output { status, stdout, stderr })
    })
    .await;
    match res {
        Ok(Ok(output)) => Ok(output),
        Ok(Err(e)) => {
            proc.kill();
            Err(e)
        }
        Err(_) => {
            proc.kill();
            Err(std::io::Error::new(std::io::ErrorKind::TimedOut, "timed out after 10s"))
        }
    }
}

/// Prepare the isolated `CODEX_HOME`, write the framing file, check that the
/// binary runs, and build a trimmed model catalog when possible.
pub async fn probe() -> Option<CodexEnv> {
    let home = home();
    let user_home = std::env::var("HOME").unwrap_or_default();
    if !user_home.is_empty() && crate::service::is_personal_codex_home(&home, &user_home) {
        eprintln!("refusing to use personal ~/.codex as LLMPIPE_CODEX_HOME; codex/ models disabled");
        return None;
    }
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
    let (catalog, models) = match run_probe_cmd(&home, &["debug", "models"]).await {
        Ok(o) if o.status.success() => {
            let raw = String::from_utf8_lossy(&o.stdout);
            let models = parse_models(&raw);
            let catalog = match trim_catalog(&raw) {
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
            };
            (catalog, models)
        }
        Ok(o) => {
            eprintln!(
                "warning: `codex debug models` failed: {}; continuing without trimmed catalog",
                String::from_utf8_lossy(&o.stderr).trim()
            );
            (None, Vec::new())
        }
        Err(e) => {
            eprintln!("warning: `codex debug models` failed ({e}); continuing without trimmed catalog");
            (None, Vec::new())
        }
    };
    Some(CodexEnv { home, framing, catalog, models, sessions: Arc::new(ThreadCache::new()) })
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

/// Extract the latest `payload.rate_limits` entry from a codex rollout JSONL
/// transcript, returning remaining percentages and reset timestamps.
pub fn parse_rate_limits(jsonl: &str) -> Option<Value> {
    for line in jsonl.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else { continue };
        let Some(rl) = v.pointer("/payload/rate_limits").and_then(Value::as_object) else {
            continue;
        };
        let mut out = serde_json::Map::new();
        if let Some(plan) = rl.get("plan_type").and_then(Value::as_str) {
            out.insert("plan_type".into(), json!(plan));
        }
        let mut found_window = false;
        for (src, fallback_prefix) in [("primary", "five_hour"), ("secondary", "weekly")] {
            let Some(win) = rl.get(src).and_then(Value::as_object) else { continue };
            let prefix = match win.get("window_minutes").and_then(Value::as_u64) {
                Some(m) if m <= 1440 => "five_hour",
                Some(_) => "weekly",
                None => fallback_prefix,
            };
            if let Some(used) = win.get("used_percent").and_then(Value::as_f64).filter(|n| n.is_finite()) {
                let remaining = (100.0 - used).clamp(0.0, 100.0);
                out.insert(format!("{prefix}_remaining_percent"), json!(remaining));
                found_window = true;
            }
            if let Some(resets) = win.get("resets_at").filter(|v| !v.is_null()) {
                out.insert(format!("{prefix}_resets_at"), resets.clone());
            }
        }
        if found_window {
            return Some(Value::Object(out));
        }
    }
    None
}

fn collect_rollouts(root: &Path, out: &mut Vec<(SystemTime, PathBuf)>) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    for e in entries.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        let path = e.path();
        if ft.is_dir() {
            collect_rollouts(&path, out);
        } else if ft.is_file() {
            let name = e.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("rollout-") && name.ends_with(".jsonl") {
                if let Ok(t) = e.metadata().and_then(|m| m.modified()) {
                    out.push((t, path));
                }
            }
        }
    }
}

fn read_rate_limits_tail(path: &Path) -> Option<Value> {
    const MAX_TAIL: u64 = 256 * 1024;
    let mut f = std::fs::File::open(path).ok()?;
    let len = f.metadata().ok()?.len();
    if len > MAX_TAIL {
        f.seek(SeekFrom::End(-(MAX_TAIL as i64))).ok()?;
    }
    let mut buf = Vec::new();
    f.read_to_end(&mut buf).ok()?;
    parse_rate_limits(&String::from_utf8_lossy(&buf))
}

/// Read the latest rate limits from the newest `rollout-*.jsonl` files under `{home}/sessions`.
pub fn latest_rate_limits(home: &str) -> Option<Value> {
    let mut rollouts = Vec::new();
    collect_rollouts(&Path::new(home).join("sessions"), &mut rollouts);
    rollouts.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in rollouts.into_iter().take(5) {
        if let Some(rl) = read_rate_limits_tail(&path) {
            return Some(rl);
        }
    }
    None
}

/// Whether the isolated `CODEX_HOME` has a saved login.
pub fn logged_in(home: &str) -> bool {
    Path::new(home).join("auth.json").exists()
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

    #[test]
    fn parse_rate_limits_picks_last_entry_and_computes_remaining() {
        let jsonl = "\
not valid json truncated prefix
{\"type\":\"event_msg\",\"payload\":{\"rate_limits\":{\"plan_type\":\"plus\",\"primary\":{\"used_percent\":50.0,\"resets_at\":1797700000},\"secondary\":{\"used_percent\":10.0,\"resets_at\":1797900000}}}}
{\"type\":\"event_msg\",\"payload\":{\"rate_limits\":null}}
{\"type\":\"event_msg\",\"payload\":{\"rate_limits\":{\"plan_type\":\"plus\",\"primary\":{\"used_percent\":0.0,\"resets_at\":1797720824},\"secondary\":{\"used_percent\":43.0,\"resets_at\":1797989661}}}}
{\"type\":\"turn.completed\"}
";
        let got = parse_rate_limits(jsonl).expect("rate limits");
        assert_eq!(
            got,
            json!({
                "plan_type": "plus",
                "five_hour_remaining_percent": 100.0,
                "five_hour_resets_at": 1797720824,
                "weekly_remaining_percent": 57.0,
                "weekly_resets_at": 1797989661
            })
        );
    }

    #[test]
    fn parse_rate_limits_clamps_and_handles_missing() {
        let clamped = r#"{"payload":{"rate_limits":{"primary":{"used_percent":120.0},"secondary":{"used_percent":-5.0}}}}"#;
        assert_eq!(
            parse_rate_limits(clamped).unwrap(),
            json!({
                "five_hour_remaining_percent": 0.0,
                "weekly_remaining_percent": 100.0
            })
        );
        assert!(parse_rate_limits("").is_none());
        assert!(parse_rate_limits(r#"{"payload":{"rate_limits":{}}}"#).is_none());
    }

    #[test]
    fn parse_rate_limits_maps_by_window_minutes() {
        let swapped = r#"{"payload":{"rate_limits":{"plan_type":"pro","primary":{"window_minutes":10080,"used_percent":25.0,"resets_at":200},"secondary":{"window_minutes":300,"used_percent":10.0,"resets_at":100}}}}"#;
        assert_eq!(
            parse_rate_limits(swapped).unwrap(),
            json!({
                "plan_type": "pro",
                "weekly_remaining_percent": 75.0,
                "weekly_resets_at": 200,
                "five_hour_remaining_percent": 90.0,
                "five_hour_resets_at": 100
            })
        );
        let weekly_only = r#"{"payload":{"rate_limits":{"primary":{"window_minutes":10080,"used_percent":40.0}}}}"#;
        assert_eq!(
            parse_rate_limits(weekly_only).unwrap(),
            json!({
                "weekly_remaining_percent": 60.0
            })
        );
    }

    #[test]
    fn latest_rate_limits_falls_back_across_five_newest_rollouts() {
        let root = std::env::temp_dir().join(format!("llmpipe-codex-rl-{}", uuid::Uuid::new_v4().simple()));
        let sessions = root.join("sessions/2026/01/01");
        std::fs::create_dir_all(&sessions).unwrap();

        let valid = r#"{"payload":{"rate_limits":{"primary":{"window_minutes":300,"used_percent":12.0}}}}"#;
        let old = sessions.join("rollout-01.jsonl");
        std::fs::write(&old, format!("{valid}\n")).unwrap();
        let newest = sessions.join("rollout-02.jsonl");
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&newest, "{\"type\":\"turn.started\"}\n").unwrap();

        let got = latest_rate_limits(root.to_str().unwrap()).expect("should fall back to older rollout");
        assert_eq!(got, json!({"five_hour_remaining_percent": 88.0}));

        // Adding 4 more newer empty rollouts pushes `old` to 6th place (outside top 5).
        for i in 3..=6 {
            std::thread::sleep(Duration::from_millis(20));
            std::fs::write(sessions.join(format!("rollout-{i:02}.jsonl")), "{\"type\":\"turn.started\"}\n").unwrap();
        }
        assert!(latest_rate_limits(root.to_str().unwrap()).is_none());

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn resolve_home_expands_tilde_and_defaults() {
        assert_eq!(resolve_home(None, "/Users/alice/.llmpipe", "/Users/alice"), "/Users/alice/.llmpipe/codex");
        assert_eq!(resolve_home(Some(String::new()), "/Users/alice/.llmpipe", "/Users/alice"), "/Users/alice/.llmpipe/codex");
        assert_eq!(resolve_home(None, "/Volumes/SSD/llmpipe", "/Users/alice"), "/Volumes/SSD/llmpipe/codex");
        assert_eq!(resolve_home(Some("~/my-codex".into()), "/Users/alice/.llmpipe", "/Users/alice"), "/Users/alice/my-codex");
        assert_eq!(resolve_home(Some("~".into()), "/Users/alice/.llmpipe", "/Users/alice"), "/Users/alice");
        assert_eq!(resolve_home(Some("/opt/codex".into()), "/Users/alice/.llmpipe", "/Users/alice"), "/opt/codex");
    }

    #[test]
    fn parse_models_extracts_slug_and_context_window() {
        let raw = r#"{
            "models": [
                {"slug": "gpt-6.2-sol", "context_window": 500000, "visibility": "list", "supported_in_api": true},
                {"slug": "gpt-6-astra", "context_window": 272000, "visibility": "list", "supported_in_api": true},
                {"slug": "gpt-6.2-sol", "context_window": 100000, "visibility": "list"},
                {"slug": "codex-auto-review", "context_window": 272000, "visibility": "hide", "supported_in_api": true},
                {"slug": "internal-only", "context_window": 128000, "visibility": "list", "supported_in_api": false},
                {"slug": "gpt-no-window"},
                {"slug": ""},
                {"slug": "bad slug"}
            ]
        }"#;
        assert_eq!(
            parse_models(raw),
            vec![
                ModelInfo { id: "codex/gpt-6.2-sol".into(), context_length: Some(500_000) },
                ModelInfo { id: "codex/gpt-6-astra".into(), context_length: Some(272_000) },
                ModelInfo { id: "codex/gpt-no-window".into(), context_length: None },
            ]
        );
        assert!(parse_models("not json").is_empty());
        assert!(parse_models(r#"{"models":[]}"#).is_empty());
    }
}
