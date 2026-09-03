//! OpenAI protocol surface. Stateless: every request is a fresh process fed the
//! client's full messages[]. No session map, no resume — under a custom system
//! prompt the CLI reports zero cache hits either way, so resume buys nothing
//! and costs session-pollution bugs.

use crate::{cli, sentinel, session, transcript, State};
use axum::{
    extract::{Json, State as St},
    http::{HeaderMap, StatusCode},
    response::{sse::{Event, Sse}, IntoResponse, Response},
};
use futures::stream::Stream;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};

const MODELS: &[(&str, &str)] = &[
    ("claude-opus-5", "opus"),
    ("claude-sonnet-5", "sonnet"),
    ("claude-haiku-4-5", "haiku"),
];

fn map_model(requested: &str) -> &'static str {
    MODELS
        .iter()
        .find(|(id, alias)| *id == requested || *alias == requested)
        .map(|(_, a)| *a)
        .unwrap_or("sonnet")
}

pub async fn models() -> Json<Value> {
    // supported_parameters is deliberately short and honest: temperature, top_p,
    // seed, n and logprobs have no CLI equivalent, so we advertise their absence
    // instead of silently ignoring them.
    Json(json!({
        "object": "list",
        "data": MODELS.iter().map(|(id, _)| json!({
            "id": id, "object": "model", "owned_by": "llmpipe",
            "supported_parameters": ["tools", "tool_choice", "stream"],
        })).collect::<Vec<_>>()
    }))
}

fn err(status: StatusCode, msg: &str, code: &str) -> Response {
    (status, Json(json!({"error": {"message": msg, "type": "invalid_request_error", "code": code}}))).into_response()
}

pub async fn chat(St(state): St<Arc<State>>, headers: HeaderMap, body: Json<Value>) -> Response {
    if let Some(want) = &state.token {
        let got = headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
        if got.strip_prefix("Bearer ") != Some(want.as_str()) {
            return err(StatusCode::UNAUTHORIZED, "bad token", "invalid_api_key");
        }
    }
    let Some(messages) = body.get("messages").and_then(Value::as_array) else {
        return err(StatusCode::BAD_REQUEST, "messages required", "missing_messages");
    };
    let tools = body.get("tools").and_then(Value::as_array).cloned().unwrap_or_default();
    let model = map_model(body.get("model").and_then(Value::as_str).unwrap_or(""));
    let plan = session::plan(messages, &tools, model, &state.cwd);
    let prompt = match &plan {
        session::Plan::Fresh { prompt, .. } => prompt.clone(),
        session::Plan::Fork { delta, .. } => delta.clone(),
    };
    let streaming = body.get("stream").and_then(Value::as_bool).unwrap_or(false);

    let Ok(permit) = state.slots.clone().acquire_owned().await else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "shutting down", "unavailable");
    };

    let mut child = match cli::spawn(&plan, model, transcript::SYSTEM_PROMPT, &state.cwd) {
        Ok(c) => c,
        Err(e) => return err(StatusCode::BAD_GATEWAY, &format!("spawn failed: {e}"), "spawn_failed"),
    };
    if let Err(e) = cli::feed(&mut child, &prompt).await {
        return err(StatusCode::BAD_GATEWAY, &format!("write failed: {e}"), "write_failed");
    }

    if streaming {
        // Take the pipes here, eagerly: the SSE generator body does not run until
        // the first poll, and anything left owned by it can be dropped first.
        let out = child.stdout.take().expect("piped");
        let errp = child.stderr.take();
        Sse::new(stream(child, out, errp, permit)).into_response()
    } else {
        collect(child, permit).await
    }
}

/// One assembled tool call, ready to emit in OpenAI shape.
fn to_tool_call(idx: usize, body: &str) -> Option<Value> {
    let v: Value = serde_json::from_str(body).ok()?;
    let name = v.get("name")?.as_str()?;
    let args = v.get("arguments").cloned().unwrap_or_else(|| json!({}));
    Some(json!({
        "index": idx,
        "id": format!("call_{}", uuid::Uuid::new_v4().simple()),
        "type": "function",
        "function": {"name": name, "arguments": serde_json::to_string(&args).ok()?},
    }))
}

fn chunk(delta: Value, finish: Option<&str>) -> String {
    json!({
        "object": "chat.completion.chunk",
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    })
    .to_string()
}

fn stream(
    child: tokio::process::Child,
    stdout: tokio::process::ChildStdout,
    stderr: Option<tokio::process::ChildStderr>,
    permit: tokio::sync::OwnedSemaphorePermit,
) -> impl Stream<Item = Result<Event, std::convert::Infallible>> {
    async_stream::stream! {
        // Held so kill_on_drop fires when the client disconnects mid-stream.
        let _child = child;
        let _permit = permit;
        if let Some(e) = stderr {
            let mut l = BufReader::new(e).lines();
            tokio::spawn(async move { while let Ok(Some(x)) = l.next_line().await { eprintln!("[cli-stderr] {x}"); } });
        }
        let mut lines = BufReader::new(stdout).lines();
        let mut sent = sentinel::Sentinel::default();
        let mut calls = 0usize;

        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            match v.get("type").and_then(Value::as_str) {
                Some("stream_event") => {
                    let d = v.pointer("/event/delta");
                    if d.and_then(|d| d.get("type")).and_then(Value::as_str) != Some("text_delta") {
                        continue; // skip thinking blocks
                    }
                    let Some(text) = d.and_then(|d| d.get("text")).and_then(Value::as_str) else { continue };
                    for ev in sent.push(text) {
                        match ev {
                            sentinel::Event::Text(t) => yield Ok(Event::default().data(chunk(json!({"content": t}), None))),
                            sentinel::Event::Call(body) => {
                                // A malformed body is returned as text, never as a
                                // fabricated call.
                                match to_tool_call(calls, &body) {
                                    Some(tc) => { calls += 1;
                                        yield Ok(Event::default().data(chunk(json!({"tool_calls": [tc]}), None))); }
                                    None => yield Ok(Event::default().data(chunk(json!({"content": body}), None))),
                                }
                            }
                        }
                    }
                }
                Some("rate_limit_event") => {
                    // Subscription quota is a utilization ratio over 5h/7d windows,
                    // not a token count. Surface it so clients can back off.
                    if let Some(u) = v.pointer("/rate_limit_info/unifiedWindows") {
                        yield Ok(Event::default().event("llmpipe.quota").data(u.to_string()));
                    }
                }
                Some("result") => {
                    meter("stream", &v);
                    if v.get("is_error").and_then(Value::as_bool) == Some(true) {
                        let m = v.get("result").and_then(Value::as_str).unwrap_or("cli error");
                        yield Ok(Event::default().data(json!({"error": {"message": m, "code": classify(m)}}).to_string()));
                    }
                }
                _ => {}
            }
        }
        if let Some(sentinel::Event::Text(t)) = sent.finish() {
            yield Ok(Event::default().data(chunk(json!({"content": t}), None)));
        }
        let finish = if calls > 0 { "tool_calls" } else { "stop" };
        yield Ok(Event::default().data(chunk(json!({}), Some(finish))));
        yield Ok(Event::default().data("[DONE]"));
    }
}

async fn collect(mut child: tokio::process::Child, permit: tokio::sync::OwnedSemaphorePermit) -> Response {
    let _permit = permit;
    let stdout = child.stdout.take().expect("piped");
    let mut lines = BufReader::new(stdout).lines();
    let (mut text, mut usage) = (String::new(), json!({}));
    let mut cli_err = None;

    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        if v.get("type").and_then(Value::as_str) == Some("result") {
            if v.get("is_error").and_then(Value::as_bool) == Some(true) {
                cli_err = Some(v.get("result").and_then(Value::as_str).unwrap_or("cli error").to_string());
            }
            meter("json", &v);
            text = v.get("result").and_then(Value::as_str).unwrap_or("").to_string();
            usage = v.get("usage").cloned().unwrap_or(json!({}));
        }
    }
    if let Some(m) = cli_err {
        let code = classify(&m);
        let status = if code == "rate_limit_exceeded" { StatusCode::TOO_MANY_REQUESTS } else { StatusCode::BAD_GATEWAY };
        return err(status, &m, code);
    }

    let mut sent = sentinel::Sentinel::default();
    let mut events = sent.push(&text);
    events.extend(sent.finish());
    let (mut content, mut tool_calls) = (String::new(), Vec::new());
    for ev in events {
        match ev {
            sentinel::Event::Text(t) => content.push_str(&t),
            sentinel::Event::Call(b) => match to_tool_call(tool_calls.len(), &b) {
                Some(tc) => tool_calls.push(tc),
                None => content.push_str(&b),
            },
        }
    }

    let mut msg = json!({"role": "assistant", "content": if content.is_empty() { Value::Null } else { json!(content) }});
    let finish = if tool_calls.is_empty() { "stop" } else {
        msg["tool_calls"] = json!(tool_calls);
        "tool_calls"
    };
    Json(json!({
        "object": "chat.completion",
        "choices": [{"index": 0, "message": msg, "finish_reason": finish}],
        "usage": openai_usage(&usage),
    })).into_response()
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
fn meter(kind: &str, v: &Value) {
    let u = v.get("usage").cloned().unwrap_or(json!({}));
    let n = |k: &str| u.get(k).and_then(Value::as_u64).unwrap_or(0);
    println!(
        "[meter] {kind} cost=${:.5} in={} cache_r={} cache_w={} out={} ms={}",
        v.get("total_cost_usd").and_then(Value::as_f64).unwrap_or(0.0),
        n("input_tokens"), n("cache_read_input_tokens"),
        n("cache_creation_input_tokens"), n("output_tokens"),
        v.get("duration_ms").and_then(Value::as_u64).unwrap_or(0),
    );
}

fn classify(msg: &str) -> &'static str {
    let m = msg.to_lowercase();
    if m.contains("limit") || m.contains("quota") { "rate_limit_exceeded" }
    else if m.contains("too long") { "context_length_exceeded" }
    else if m.contains("auth") || m.contains("login") { "invalid_api_key" }
    else { "upstream_error" }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_includes_cache() {
        let u = json!({"input_tokens": 9, "cache_read_input_tokens": 6848, "cache_creation_input_tokens": 105, "output_tokens": 50});
        assert_eq!(openai_usage(&u)["prompt_tokens"], 6962);
    }

    #[test]
    fn malformed_call_is_not_fabricated() {
        assert!(to_tool_call(0, "{\"arguments\":{}}").is_none()); // no name
        assert!(to_tool_call(0, "not json").is_none());
        assert!(to_tool_call(0, "{\"name\":\"f\"}").is_some());
    }

    #[test]
    fn unknown_model_falls_back() {
        assert_eq!(map_model("gpt-4o"), "sonnet");
        assert_eq!(map_model("claude-haiku-4-5"), "haiku");
    }

    #[test]
    fn quota_error_classified() {
        assert_eq!(classify("You've hit your limit · resets at 5pm"), "rate_limit_exceeded");
        assert_eq!(classify("Prompt is too long"), "context_length_exceeded");
    }
}
