//! The only module that touches the `agy` (Antigravity) binary.
//!
//! Like claude and codex, agy is wrapped as a plain model: a dedicated agent
//! definition (`~/.gemini/config/agents/llmpipe.md`) disables tools and
//! command execution and installs the shared framing prompt. The hard
//! guarantee is `parse`: any step outside `ALLOWED_STEP_TYPES` or any
//! unexpected top-level event returns `Out::Refused` so the process group is
//! killed immediately.

use crate::backend::{ModelInfo, Out, Proc};
use crate::session::ThreadCache;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::{Output, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// Resolved environment for spawning `agy`.
pub struct AgyEnv {
    pub agent: String,
    pub project: String,
    pub models: Vec<ModelInfo>,
    pub sessions: Arc<ThreadCache>,
}

const AGENT_NAME: &str = "llmpipe";
/// Conservative cap on `-p=<prompt>` argv length to stay safely below macOS
/// `ARG_MAX` (256 KiB including envp) and return a clean 400 instead of `E2BIG`.
const MAX_PROMPT_BYTES: usize = 200_000;

fn validate_prompt(prompt: &str) -> std::io::Result<()> {
    if prompt.len() > MAX_PROMPT_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!(
                "rendered prompt ({} bytes) exceeds agy CLI argument limit ({MAX_PROMPT_BYTES} bytes)",
                prompt.len()
            ),
        ));
    }
    if prompt.contains('\0') {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "rendered prompt contains NUL byte, which agy CLI arguments cannot carry",
        ));
    }
    Ok(())
}

/// Dedicated `agy` project name: `LLMPIPE_AGY_PROJECT` if non-empty, else `"llmpipe"`.
pub fn project() -> String {
    std::env::var("LLMPIPE_AGY_PROJECT")
        .ok()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "llmpipe".into())
}

/// Step types a model-only turn produces. Anything else (tool execution, file
/// edits, shell commands, ...) is the agent acting and is refused.
const ALLOWED_STEP_TYPES: &[&str] = &["user_input", "system_message", "agent_response", "thinking"];

fn agent_doc() -> String {
    format!(
        "---\n\
         name: {AGENT_NAME}\n\
         description: Plain text model with no tools, for gateway use\n\
         tools: []\n\
         mainAgent: true\n\
         subagent: false\n\
         commandExecutionPolicy: off\n\
         ---\n\
         \n\
         {}\n",
        crate::transcript::SYSTEM_PROMPT
    )
}

/// Run a bounded startup probe command in its own process group so a hung
/// `agy` (and anything it spawned) is killed on timeout.
async fn run_probe_cmd(args: &[&str]) -> std::io::Result<Output> {
    let mut proc = Proc::new(
        Command::new("agy")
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

/// Parse tab-separated `agy models` output (`<slug>\t<display name>`) into
/// `agy/<slug>` entries, skipping blank or non-slug status lines and
/// deduplicating while preserving order.
pub fn parse_models(raw: &str) -> Vec<ModelInfo> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in raw.lines() {
        let slug = line.trim().split('\t').next().unwrap_or("").trim();
        if slug.is_empty() || slug.chars().any(char::is_whitespace) {
            continue;
        }
        let id = if slug.starts_with("agy/") {
            slug.to_string()
        } else {
            format!("agy/{slug}")
        };
        if seen.insert(id.clone()) {
            out.push(ModelInfo { id, context_length: None });
        }
    }
    out
}

/// Write the no-tool agent definition, verify `agy --version`, and discover
/// available models via `agy models`.
pub async fn probe() -> Option<AgyEnv> {
    let home = std::env::var("HOME").ok().filter(|h| !h.is_empty());
    let Some(home) = home else {
        eprintln!("HOME not set; agy/ models disabled");
        return None;
    };
    let agent_path = PathBuf::from(&home).join(".gemini/config/agents/llmpipe.md");
    let ready = agent_path
        .parent()
        .map(std::fs::create_dir_all)
        .transpose()
        .and_then(|_| std::fs::write(&agent_path, agent_doc()));
    if let Err(e) = ready {
        eprintln!("cannot write {}: {e}; agy/ models disabled", agent_path.display());
        return None;
    }
    match run_probe_cmd(&["--version"]).await {
        Ok(o) if o.status.success() => {
            println!("agy {}", String::from_utf8_lossy(&o.stdout).trim());
        }
        Ok(o) => {
            eprintln!(
                "`agy --version` failed: {}; agy/ models disabled",
                String::from_utf8_lossy(&o.stderr).trim()
            );
            return None;
        }
        Err(e) => {
            println!("agy not runnable ({e}); agy/ models disabled");
            return None;
        }
    }
    let models = match run_probe_cmd(&["models"]).await {
        Ok(o) if o.status.success() => parse_models(&String::from_utf8_lossy(&o.stdout)),
        Ok(o) => {
            eprintln!(
                "warning: `agy models` failed: {}; using default agy model list",
                String::from_utf8_lossy(&o.stderr).trim()
            );
            Vec::new()
        }
        Err(e) => {
            eprintln!("warning: `agy models` failed ({e}); using default agy model list");
            Vec::new()
        }
    };
    Some(AgyEnv {
        agent: AGENT_NAME.into(),
        project: project(),
        models,
        sessions: Arc::new(ThreadCache::new()),
    })
}

/// Spawn `agy`, resuming an idle cached conversation when a prefix matches or
/// starting a fresh conversation otherwise.
pub fn spawn(
    model: &str,
    raw_messages: &[Value],
    prepared: &crate::multimodal::Prepared,
    tools: &[Value],
    effort: Option<&str>,
    env: &AgyEnv,
    cwd: &str,
) -> std::io::Result<(Proc, String)> {
    let model_key = format!("agy/{model}#{}", effort.unwrap_or(""));
    let checkout = env
        .sessions
        .checkout_rendered(raw_messages, &prepared.messages, tools, &model_key);
    validate_prompt(&checkout.prompt)?;

    let mut cmd = Command::new("agy");
    cmd.args(["--output-format", "stream-json", "--disable-slash-commands"])
        .args(["--project", &env.project])
        .arg(format!("--agent={}", env.agent));
    if !model.is_empty() {
        cmd.args(["--model", model]);
    }
    if let Some(e) = effort {
        cmd.args(["--effort", e]);
    }
    if let Some(cid) = checkout.resume_id {
        cmd.args(["--conversation", cid.as_str()]);
    }
    // Go-style flag attachment keeps prompts starting with `-` from being parsed as flags.
    cmd.arg(format!("-p={}", checkout.prompt))
        .current_dir(cwd)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    // Prompt is already passed via `-p=`; returning an empty stdin payload lets
    // `backend::feed` close stdin cleanly.
    Ok((Proc::new(cmd.spawn()?, Some(checkout.lease)), String::new()))
}

fn openai_usage(u: &Value) -> Value {
    let input = u.get("input_tokens").and_then(Value::as_u64).unwrap_or(0);
    let output = u.get("output_tokens").and_then(Value::as_u64).unwrap_or(0);
    let total = u.get("total_tokens").and_then(Value::as_u64).unwrap_or(input + output);
    json!({
        "prompt_tokens": input,
        "completion_tokens": output,
        "total_tokens": total,
    })
}

/// Fail-closed translation of one `agy --output-format stream-json` line.
pub fn parse(v: &Value) -> Vec<Out> {
    match v.get("event").and_then(Value::as_str) {
        Some("init") => vec![],
        Some("step_update") => {
            let st = v.pointer("/step_update/step_type").and_then(Value::as_str);
            if !st.is_some_and(|s| ALLOWED_STEP_TYPES.contains(&s)) {
                return vec![Out::Refused(format!("agy attempted step: {}", st.unwrap_or("unknown")))];
            }
            if st == Some("agent_response") {
                if let Some(delta) = v
                    .pointer("/step_update/text_delta")
                    .and_then(Value::as_str)
                    .filter(|d| !d.is_empty())
                {
                    return vec![Out::Text(delta.to_string())];
                }
            }
            vec![]
        }
        Some("result") => {
            let mut out = Vec::new();
            if let Some(u) = v.pointer("/result/usage") {
                out.push(Out::Usage(openai_usage(u)));
            }
            if v.pointer("/result/status").and_then(Value::as_str) == Some("SUCCESS") {
                out.push(Out::Done);
            } else {
                let msg = v
                    .pointer("/result/error")
                    .or_else(|| v.pointer("/result/status"))
                    .and_then(Value::as_str)
                    .unwrap_or("agy error")
                    .to_string();
                out.push(Out::Failed(msg));
            }
            out
        }
        other => vec![Out::Refused(format!("unexpected agy event: {}", other.unwrap_or("missing")))],
    }
}

/// Parse tab-separated `agy usage` output into structured remaining-percent JSON.
pub fn parse_usage(raw: &str) -> Option<Value> {
    let mut gemini = serde_json::Map::new();
    let mut claude_gpt = serde_json::Map::new();

    for line in raw.lines() {
        let mut cols = line.split('\t');
        let Some(group_raw) = cols.next().map(str::trim) else { continue };
        let Some(window_raw) = cols.next().map(str::trim) else { continue };
        let Some(value_raw) = cols.next().map(str::trim) else { continue };
        let reset_raw = cols.next().map(str::trim).unwrap_or("");

        let group_lc = group_raw.to_ascii_lowercase();
        let target = if group_lc.contains("gemini") {
            &mut gemini
        } else if group_lc.contains("claude") || group_lc.contains("gpt") {
            &mut claude_gpt
        } else {
            continue;
        };

        let window_lc = window_raw.to_ascii_lowercase();
        let prefix = if window_lc.contains("five hour") || window_lc.contains("5h") {
            "five_hour"
        } else if window_lc.contains("weekly") {
            "weekly"
        } else {
            continue;
        };

        let pct = value_raw
            .strip_suffix('%')
            .and_then(|n| n.trim().parse::<f64>().ok())
            .filter(|n| n.is_finite())
            .map(|n| json!(n))
            .unwrap_or(Value::Null);
        target.insert(format!("{prefix}_remaining_percent"), pct);
        if !reset_raw.is_empty() {
            target.insert(format!("{prefix}_resets_at"), json!(reset_raw));
        }
    }

    let mut root = serde_json::Map::new();
    if !gemini.is_empty() {
        root.insert("gemini".into(), Value::Object(gemini));
    }
    if !claude_gpt.is_empty() {
        root.insert("claude_gpt".into(), Value::Object(claude_gpt));
    }
    if root.is_empty() {
        None
    } else {
        Some(Value::Object(root))
    }
}

/// Query `agy usage` with bounded timeout and process-group cleanup.
pub async fn fetch_usage() -> Option<Value> {
    let out = run_probe_cmd(&["usage"]).await.ok()?;
    if !out.status.success() {
        return None;
    }
    parse_usage(&String::from_utf8_lossy(&out.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(line: &str) -> Vec<Out> {
        parse(&serde_json::from_str(line).unwrap())
    }

    #[test]
    fn init_and_allowed_steps() {
        assert_eq!(p(r#"{"event":"init","conversation_id":"conv-123"}"#), vec![]);
        assert_eq!(
            p(r#"{"event":"step_update","step_update":{"step_type":"user_input"}}"#),
            vec![]
        );
        assert_eq!(
            p(r#"{"event":"step_update","step_update":{"step_type":"system_message"}}"#),
            vec![]
        );
        assert_eq!(
            p(r#"{"event":"step_update","step_update":{"step_type":"thinking"}}"#),
            vec![]
        );
        assert_eq!(
            p(r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":""}}"#),
            vec![]
        );
        assert_eq!(
            p(r#"{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"hello"}}"#),
            vec![Out::Text("hello".into())]
        );
    }

    #[test]
    fn disallowed_step_is_refused() {
        assert_eq!(
            p(r#"{"event":"step_update","step_update":{"step_type":"run_command"}}"#),
            vec![Out::Refused("agy attempted step: run_command".into())]
        );
        assert_eq!(
            p(r#"{"event":"step_update","step_update":{}}"#),
            vec![Out::Refused("agy attempted step: unknown".into())]
        );
    }

    #[test]
    fn result_success_and_failure() {
        assert_eq!(
            p(r#"{"event":"result","result":{"status":"SUCCESS","usage":{"input_tokens":100,"output_tokens":25,"total_tokens":125}}}"#),
            vec![
                Out::Usage(json!({"prompt_tokens": 100, "completion_tokens": 25, "total_tokens": 125})),
                Out::Done,
            ]
        );
        assert_eq!(
            p(r#"{"event":"result","result":{"status":"SUCCESS","usage":{"input_tokens":40,"output_tokens":10}}}"#),
            vec![
                Out::Usage(json!({"prompt_tokens": 40, "completion_tokens": 10, "total_tokens": 50})),
                Out::Done,
            ]
        );
        assert_eq!(
            p(r#"{"event":"result","result":{"status":"FAILED","error":"quota exceeded"}}"#),
            vec![Out::Failed("quota exceeded".into())]
        );
        assert_eq!(
            p(r#"{"event":"result","result":{"status":"CANCELLED"}}"#),
            vec![Out::Failed("CANCELLED".into())]
        );
        assert_eq!(
            p(r#"{"event":"result","result":{}}"#),
            vec![Out::Failed("agy error".into())]
        );
    }

    #[test]
    fn unknown_event_is_refused() {
        assert_eq!(
            p(r#"{"event":"tool_request","name":"bash"}"#),
            vec![Out::Refused("unexpected agy event: tool_request".into())]
        );
        assert_eq!(
            p(r#"{"step_type":"agent_response"}"#),
            vec![Out::Refused("unexpected agy event: missing".into())]
        );
    }

    #[test]
    fn parse_usage_parses_tab_separated_limits() {
        let raw = "\
Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-27T04:54:30Z
Gemini Models\tFive Hour Limit Remaining\t97%\t2026-12-20T22:27:54Z
Claude and GPT models\tWeekly Limit Remaining\t0%\t2026-12-24T06:11:30Z
Claude and GPT models\tFive Hour Limit Remaining\tdisabled\t
";
        let got = parse_usage(raw).expect("valid usage");
        assert_eq!(
            got,
            json!({
                "gemini": {
                    "five_hour_remaining_percent": 97.0,
                    "five_hour_resets_at": "2026-12-20T22:27:54Z",
                    "weekly_remaining_percent": 99.0,
                    "weekly_resets_at": "2026-12-27T04:54:30Z"
                },
                "claude_gpt": {
                    "five_hour_remaining_percent": null,
                    "weekly_remaining_percent": 0.0,
                    "weekly_resets_at": "2026-12-24T06:11:30Z"
                }
            })
        );
    }

    #[test]
    fn parse_usage_rejects_empty_or_unrecognized() {
        assert!(parse_usage("").is_none());
        assert!(parse_usage("not\ttab\tusage").is_none());
        assert!(parse_usage("Other Models\tWeekly Limit Remaining\t50%\t2026-12-27T00:00:00Z").is_none());
    }

    #[test]
    fn validate_prompt_rejects_oversized_or_nul() {
        assert!(validate_prompt("hello").is_ok());
        assert!(validate_prompt(&"a".repeat(MAX_PROMPT_BYTES)).is_ok());
        let too_big = validate_prompt(&"a".repeat(MAX_PROMPT_BYTES + 1)).unwrap_err();
        assert_eq!(too_big.kind(), std::io::ErrorKind::InvalidInput);
        let has_nul = validate_prompt("hi\0there").unwrap_err();
        assert_eq!(has_nul.kind(), std::io::ErrorKind::InvalidInput);
    }

    #[test]
    fn parse_models_extracts_tab_separated_slugs() {
        let raw = "\
Fetching available models...
gemini-4-neon-high\tGemini Neon (High)
gemini-4-carbon-medium\tGemini Carbon (Medium)
gemini-4-neon-high\tDuplicate
claude-opus-5-5-high\tClaude Opus 5.5 (High)

";
        assert_eq!(
            parse_models(raw),
            vec![
                ModelInfo { id: "agy/gemini-4-neon-high".into(), context_length: None },
                ModelInfo { id: "agy/gemini-4-carbon-medium".into(), context_length: None },
                ModelInfo { id: "agy/claude-opus-5-5-high".into(), context_length: None },
            ]
        );
        assert!(parse_models("").is_empty());
        assert!(parse_models("Fetching available models...\n").is_empty());
    }
}
