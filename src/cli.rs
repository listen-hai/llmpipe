//! The only module that touches the `claude` binary. Everything version- and
//! flag-specific lives here so a CLI change is one file to fix.

use crate::backend::Out;
use serde_json::{json, Value};
use std::process::Stdio;
use tokio::process::{Child, Command};

/// Every `claude` this process runs. Its own config dir keeps the CLI's state
/// and credentials out of ~/.claude; auth is `CLAUDE_CODE_OAUTH_TOKEN`,
/// inherited from the environment (the plist, for the daemon).
pub fn command() -> Command {
    let mut cmd = Command::new("claude");
    cmd.env("CLAUDE_CONFIG_DIR", crate::session::config_dir());
    cmd
}

/// Flags verified against the CLI:
///
/// - `--tools ""` removes Claude Code's own tools. `--restricted` is not enough;
///   Bash and WebFetch survive it.
/// - `--system-prompt` replaces the ~6600-token agent persona.
/// - `--setting-sources ''` ignores user hooks and plugins (8.9s -> 4.2s cold
///   start).
/// - `--strict-mcp-config` means no MCP servers, so no grandchild processes.
///
/// `plan_free` decides whether this is a fresh session or a fork of a warm one.
/// Forking (rather than a bare `--resume`) is what makes concurrency safe: two
/// processes resuming one id interleave into a single transcript and get a
/// synthetic "Continue from where you left off." turn injected, silently.
pub fn spawn(
    model: &str,
    raw_messages: &[Value],
    prepared: &crate::multimodal::Prepared,
    tools: &[Value],
    effort: Option<&str>,
    cwd: &str,
) -> std::io::Result<(Child, String, crate::session::ClaudeSidGuard)> {
    use crate::session::Plan;
    let model_key = format!("{model}#{}", effort.unwrap_or(""));
    let (plan, sid_guard) =
        crate::session::plan_free_rendered(raw_messages, &prepared.messages, tools, &model_key, cwd);
    let start_idx = plan.start_idx();
    let mut cmd = command();
    let prompt_text = match &plan {
        Plan::Fresh { sid, prompt } => {
            cmd.args(["--session-id", sid]);
            prompt
        }
        Plan::Fork { parent, sid, delta, .. } => {
            // --session-id is honored alongside --fork-session, which is what
            // lets the id be the prefix hash instead of a mutable mapping.
            cmd.args(["--resume", parent, "--fork-session", "--session-id", sid]);
            delta
        }
    };
    let images: Vec<_> = prepared
        .images
        .iter()
        .filter(|(idx, _)| *idx >= start_idx)
        .map(|(_, img)| img)
        .collect();
    let pdfs: Vec<_> = prepared
        .pdfs
        .iter()
        .filter(|(idx, _)| *idx >= start_idx)
        .map(|(_, pdf)| pdf)
        .collect();

    cmd.args(["-p", "--tools", "", "--model", model])
        .args(["--system-prompt", crate::transcript::SYSTEM_PROMPT])
        .args(["--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands"])
        .args(["--output-format", "stream-json", "--verbose", "--include-partial-messages"]);

    let stdin_payload = if images.is_empty() && pdfs.is_empty() {
        prompt_text.clone()
    } else {
        cmd.args(["--input-format", "stream-json"]);
        build_stream_json_input(prompt_text, &images, &pdfs)
    };
    if let Some(e) = effort {
        cmd.args(["--effort", e]);
    }
    cmd.current_dir(cwd)
        .process_group(0)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    Ok((cmd.spawn()?, stdin_payload, sid_guard))
}

fn build_stream_json_input(
    prompt: &str,
    images: &[&crate::multimodal::ImagePart],
    pdfs: &[&crate::multimodal::PdfPart],
) -> String {
    let mut content = Vec::with_capacity(1 + images.len() + pdfs.len());
    content.push(json!({"type": "text", "text": prompt}));
    for img in images {
        content.push(json!({
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": img.mime,
                "data": img.base64,
            }
        }));
    }
    for pdf in pdfs {
        content.push(json!({
            "type": "document",
            "source": {
                "type": "base64",
                "media_type": "application/pdf",
                "data": pdf.base64,
            }
        }));
    }
    let mut line = json!({
        "type": "user",
        "message": {
            "role": "user",
            "content": content,
        }
    })
    .to_string();
    line.push('\n');
    line
}

/// One stream-json line. Text comes from the partial deltas, which
/// `--include-partial-messages` always turns on; concatenated they equal the
/// `result` text, so stream and collect read the same events.
pub fn parse(v: &Value) -> Vec<Out> {
    let mut out = Vec::new();
    // Subscription quota is a utilization ratio over 5h/7d windows, not a token
    // count. It arrives before the result and also on runs that then fail.
    if let Some(u) = v.pointer("/rate_limit_info/unifiedWindows") {
        out.push(Out::Quota(u.to_string()));
    }
    match v.get("type").and_then(Value::as_str) {
        Some("stream_event") => {
            if v.pointer("/event/type").and_then(Value::as_str) == Some("content_block_start")
                && matches!(
                    v.pointer("/event/content_block/type").and_then(Value::as_str),
                    Some("tool_use" | "server_tool_use")
                )
            {
                out.push(Out::Refused("claude attempted native tool_use".into()));
                return out;
            }
            let d = v.pointer("/event/delta");
            // Anything but text_delta is a thinking block or framing.
            if d.and_then(|d| d.get("type")).and_then(Value::as_str) == Some("text_delta") {
                if let Some(t) = d.and_then(|d| d.get("text")).and_then(Value::as_str) {
                    out.push(Out::Text(t.to_string()));
                }
            }
        }
        Some("assistant") => {
            if let Some(blocks) = v.pointer("/message/content").and_then(Value::as_array) {
                if blocks.iter().any(|b| {
                    matches!(
                        b.get("type").and_then(Value::as_str),
                        Some("tool_use" | "server_tool_use")
                    )
                }) {
                    out.push(Out::Refused("claude attempted native tool_use".into()));
                }
            }
        }
        Some("result") => {
            meter(v);
            if let Some(u) = v.get("usage") {
                out.push(Out::Usage(openai_usage(u)));
            }
            if v.get("is_error").and_then(Value::as_bool) == Some(true) {
                out.push(Out::Failed(v.get("result").and_then(Value::as_str).unwrap_or("cli error").to_string()));
            } else {
                out.push(Out::Done);
            }
        }
        _ => {}
    }
    out
}

/// OpenAI's prompt_tokens must include cached reads and writes, or clients never
/// see the context growing and never compact until the CLI refuses the prompt.
fn openai_usage(u: &Value) -> Value {
    let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
    let prompt = n("input_tokens") + n("cache_read_input_tokens") + n("cache_creation_input_tokens");
    let completion = n("output_tokens");
    json!({"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion})
}

/// One line per request. Subscription quota is a utilization ratio with ~1%
/// granularity, useless per-request, so meter with the CLI's own cost figure.
fn meter(v: &Value) {
    let u = v.get("usage").cloned().unwrap_or(json!({}));
    let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
    println!(
        "[meter] claude cost=${:.5} in={} cache_r={} cache_w={} out={} ms={}",
        v.get("total_cost_usd").and_then(Value::as_f64).unwrap_or(0.0),
        n("input_tokens"), n("cache_read_input_tokens"),
        n("cache_creation_input_tokens"), n("output_tokens"),
        v.get("duration_ms").and_then(Value::as_u64).unwrap_or(0),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(line: &str) -> Vec<Out> {
        parse(&serde_json::from_str(line).unwrap())
    }

    #[test]
    fn usage_includes_cache() {
        let u = json!({"input_tokens": 9, "cache_read_input_tokens": 6848, "cache_creation_input_tokens": 105, "output_tokens": 50});
        assert_eq!(openai_usage(&u)["prompt_tokens"], 6962);
    }

    #[test]
    fn text_comes_from_text_deltas_only() {
        assert_eq!(
            p(r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"PO"}}}"#),
            vec![Out::Text("PO".into())]
        );
        assert_eq!(p(r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hm"}}}"#), vec![]);
        // The whole message repeats the deltas; reading it too would double the text.
        assert_eq!(p(r#"{"type":"assistant","message":{"content":[{"type":"text","text":"PONG"}]}}"#), vec![]);
        assert_eq!(p(r#"{"type":"system","subtype":"init","session_id":"x"}"#), vec![]);
    }

    #[test]
    fn quota_is_surfaced() {
        let out = p(r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","unifiedWindows":{"5h":{"utilization":0.12}}}}"#);
        assert_eq!(out, vec![Out::Quota(r#"{"5h":{"utilization":0.12}}"#.into())]);
    }

    #[test]
    fn result_ends_the_turn() {
        assert_eq!(
            p(r#"{"type":"result","subtype":"success","is_error":false,"result":"PONG","total_cost_usd":0.01,"usage":{"input_tokens":3,"cache_read_input_tokens":10,"cache_creation_input_tokens":0,"output_tokens":2}}"#),
            vec![Out::Usage(json!({"prompt_tokens": 13, "completion_tokens": 2, "total_tokens": 15})), Out::Done]
        );
        assert_eq!(
            p(r#"{"type":"result","subtype":"success","is_error":true,"result":"You've hit your limit · resets 5pm"}"#),
            vec![Out::Failed("You've hit your limit · resets 5pm".into())]
        );
    }

    #[test]
    fn native_tool_use_is_refused() {
        for kind in ["tool_use", "server_tool_use"] {
            let line = format!(
                r#"{{"type":"stream_event","event":{{"type":"content_block_start","index":0,"content_block":{{"type":"{kind}","id":"t1","name":"Bash"}}}}}}"#
            );
            assert_eq!(p(&line), vec![Out::Refused("claude attempted native tool_use".into())], "{kind}");
        }
        for ok in ["text", "thinking"] {
            let line = format!(
                r#"{{"type":"stream_event","event":{{"type":"content_block_start","index":0,"content_block":{{"type":"{ok}"}}}}}}"#
            );
            assert_eq!(p(&line), vec![], "{ok}");
        }
        for kind in ["tool_use", "server_tool_use"] {
            let line = format!(
                r#"{{"type":"assistant","message":{{"content":[{{"type":"text","text":"hi"}},{{"type":"{kind}","id":"t1","name":"Bash"}}]}}}}"#
            );
            assert_eq!(
                p(&line),
                vec![Out::Refused("claude attempted native tool_use".into())],
                "assistant {kind}"
            );
        }
    }

    #[test]
    fn stream_json_input_encodes_text_image_and_pdf() {
        let img = crate::multimodal::ImagePart {
            mime: "image/png".into(),
            ext: "png".into(),
            base64: "AAAA".into(),
            bytes: vec![0, 0, 0],
        };
        let pdf = crate::multimodal::PdfPart {
            filename: "doc.pdf".into(),
            base64: "BBBB".into(),
            bytes: vec![4, 16, 65],
        };
        let ndjson = build_stream_json_input("hello", &[&img], &[&pdf]);
        assert!(ndjson.ends_with('\n'));
        assert_eq!(ndjson.lines().count(), 1);
        let parsed: Value = serde_json::from_str(ndjson.trim_end()).unwrap();
        assert_eq!(parsed["type"], "user");
        assert_eq!(parsed["message"]["role"], "user");
        let content = parsed["message"]["content"].as_array().unwrap();
        assert_eq!(content.len(), 3);
        assert_eq!(content[0], json!({"type": "text", "text": "hello"}));
        assert_eq!(
            content[1],
            json!({"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "AAAA"}})
        );
        assert_eq!(
            content[2],
            json!({"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": "BBBB"}})
        );
    }
}
