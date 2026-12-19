//! OpenAI wire shapes over the `claude` CLI.
//!
//! A request whose prefix was served before resumes that session and sends only
//! the delta; anything else replays in full. See `session` for why the id is the
//! prefix hash and why resumes fork.

use crate::{cli, route, sentinel, session, transcript, State};
use axum::{
    extract::{Json, State as St},
    http::{HeaderMap, StatusCode},
    response::{sse::{Event, Sse}, IntoResponse, Response},
};
use futures::stream::Stream;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};

/// What `/v1/models` advertises, mapped to the CLI's tier aliases. Only an
/// advertisement: the CLI accepts every alias it knows and any full model id,
/// so anything not listed here is passed through unchanged and a new model
/// needs no change on this side. The CLI rejects a name it doesn't know, and
/// that error reaches the client instead of a silent substitution.
const MODELS: &[(&str, &str)] = &[
    ("claude-fable-5", "fable"),
    ("claude-opus-5", "opus"),
    ("claude-sonnet-5", "sonnet"),
    ("claude-haiku-4-5", "haiku"),
];

/// A request without a model gets `LLMPIPE_MODEL`, else `sonnet`.
fn map_model(requested: &str) -> &str {
    if requested.is_empty() {
        return default_model();
    }
    MODELS
        .iter()
        .find(|(id, _)| *id == requested)
        .map(|(_, a)| *a)
        .unwrap_or(requested)
}

/// Every endpoint that reveals the gateway exists is behind the token, not just
/// the one that spends quota.
fn authorized(state: &State, headers: &HeaderMap) -> Option<Response> {
    let want = state.token.as_ref()?;
    let got = headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
    (got.strip_prefix("Bearer ") != Some(want.as_str()))
        .then(|| err(StatusCode::UNAUTHORIZED, "bad token", "invalid_api_key"))
}

/// Binding 127.0.0.1 keeps other machines out but not a web page: DNS rebinding
/// points an attacker's hostname at 127.0.0.1, and the browser then treats the
/// gateway as same-origin and lets the page spend the subscription. The page
/// cannot forge `Host`, so only a loopback name gets in. Runs before the token
/// check, and on every route, `/healthz` included.
pub async fn local_only(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let host = req
        .headers()
        .get("host")
        .and_then(|v| v.to_str().ok())
        .or_else(|| req.uri().host());
    if host.is_some_and(is_loopback_host) {
        next.run(req).await
    } else {
        err(StatusCode::FORBIDDEN, "only loopback Host names are served", "forbidden_host")
    }
}

/// `localhost`, `127.0.0.1` or `[::1]`, with or without a port.
fn is_loopback_host(h: &str) -> bool {
    let name = match h.strip_prefix('[') {
        Some(v6) => v6.split(']').next().unwrap_or(""),
        None => h.rsplit_once(':').map_or(h, |(n, _)| n),
    };
    matches!(name.to_ascii_lowercase().as_str(), "localhost" | "127.0.0.1" | "::1")
}

pub async fn models(St(state): St<Arc<State>>, headers: HeaderMap) -> Response {
    // supported_parameters is deliberately short and honest: temperature, top_p,
    // seed, n and logprobs have no CLI equivalent, so we advertise their absence
    // instead of silently ignoring them.
    if let Some(e) = authorized(&state, &headers) {
        return e;
    }
    Json(json!({
        "object": "list",
        "data": MODELS.iter().map(|(id, _)| json!({
            "id": id, "object": "model", "owned_by": "llmpipe",
            "supported_parameters": ["tools", "tool_choice", "stream"],
        })).collect::<Vec<_>>()
    })).into_response()
}

fn default_model() -> &'static str {
    // Leaked once: the value never changes for the life of the process.
    static DEFAULT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    DEFAULT.get_or_init(|| std::env::var("LLMPIPE_MODEL").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "sonnet".into()))
}

/// OpenAI clients branch on `type`, not just the HTTP status.
fn err_type(code: &str) -> &'static str {
    match code {
        "rate_limit_exceeded" => "rate_limit_error",
        "invalid_api_key" => "authentication_error",
        "upstream_error" | "spawn_failed" | "write_failed" | "timeout" | "backend_unavailable" => "server_error",
        "forbidden_host" => "permission_error",
        _ => "invalid_request_error",
    }
}

fn err(status: StatusCode, msg: &str, code: &str) -> Response {
    (status, Json(json!({"error": {"message": msg, "type": err_type(code), "code": code}}))).into_response()
}

pub async fn chat(
    St(state): St<Arc<State>>,
    headers: HeaderMap,
    // Rejected here rather than by the extractor: axum's own rejection is plain
    // text, and a client parsing every failure as an OpenAI error chokes on it
    // at the first malformed body.
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let body = match body {
        Ok(b) => b,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e.body_text(), "invalid_request"),
    };
    if let Some(e) = authorized(&state, &headers) {
        return e;
    }
    let Some(messages) = body.get("messages").and_then(Value::as_array).filter(|m| !m.is_empty())
    else {
        return err(StatusCode::BAD_REQUEST, "messages required", "missing_messages");
    };
    let tools = body.get("tools").and_then(Value::as_array).cloned().unwrap_or_default();
    // OpenAI nests the name under `function`, but clients also send it flat, and
    // a name we fail to recognize here silently turns that tool's calls into
    // plain text — the tool loop then just stops, with no error anywhere.
    let declared: Vec<String> = tools.iter().filter_map(tool_name).collect();
    let model = match route::route(body.get("model").and_then(Value::as_str).unwrap_or("")) {
        Ok((route::Backend::Claude, m)) => map_model(m),
        Ok((route::Backend::Codex, _)) => {
            return err(StatusCode::NOT_IMPLEMENTED, "the codex backend is not built yet", "backend_unavailable")
        }
        Err(m) => return err(StatusCode::BAD_REQUEST, &m, "model_not_found"),
    };
    let plan = session::plan_free(messages, &tools, model, &state.cwd);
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

    let deadline = state.timeout;
    if streaming {
        // Take the pipes here, eagerly: the SSE generator body does not run until
        // the first poll, and anything left owned by it can be dropped first.
        let out = child.stdout.take().expect("piped");
        let errp = child.stderr.take();
        Sse::new(stream(child, out, errp, permit, deadline, declared)).into_response()
    } else {
        collect(child, permit, deadline, declared).await
    }
}

/// A tool's name, however the client shaped its declaration.
fn tool_name(t: &Value) -> Option<String> {
    t.pointer("/function/name")
        .or_else(|| t.get("name"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// One assembled tool call, ready to emit in OpenAI shape.
/// `declared` is the client's `tools[]`. A parsed call naming anything else is
/// not a call — the real API can only return a function the caller offered, and
/// without this check a name lifted out of untrusted content becomes one.
fn to_tool_call(idx: usize, body: &str, declared: &[String]) -> Option<Value> {
    let v: Value = serde_json::from_str(body).ok()?;
    let name = v.get("name")?.as_str()?;
    if !declared.iter().any(|d| d == name) {
        return None;
    }
    let args = v.get("arguments").cloned().unwrap_or_else(|| json!({}));
    Some(json!({
        "index": idx,
        "id": format!("call_{}", uuid::Uuid::new_v4().simple()),
        "type": "function",
        "function": {"name": name, "arguments": serde_json::to_string(&args).ok()?},
    }))
}

/// Some clients key their streaming state on `id` and reject a chunk without
/// one, so every chunk in a response carries the same generated id.
fn chunk(id: &str, delta: Value, finish: Option<&str>) -> String {
    json!({
        "id": id,
        "object": "chat.completion.chunk",
        "created": now(),
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    })
    .to_string()
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn response_id() -> String {
    format!("chatcmpl-{}", uuid::Uuid::new_v4().simple())
}

fn stream(
    child: tokio::process::Child,
    stdout: tokio::process::ChildStdout,
    stderr: Option<tokio::process::ChildStderr>,
    permit: tokio::sync::OwnedSemaphorePermit,
    deadline: std::time::Duration,
    declared: Vec<String>,
) -> impl Stream<Item = Result<Event, std::convert::Infallible>> {
    async_stream::stream! {
        // Held so kill_on_drop fires when the client disconnects mid-stream.
        let _child = child;
        let _permit = permit;
        // Kept, not just echoed: if the CLI dies without answering, its last
        // stderr line is the only explanation the client can be given.
        let errs = tokio::spawn(async move {
            let mut buf = String::new();
            if let Some(e) = stderr {
                let mut l = BufReader::new(e).lines();
                while let Ok(Some(x)) = l.next_line().await {
                    eprintln!("[cli-stderr] {x}");
                    buf.push_str(&x);
                    buf.push('\n');
                }
            }
            buf
        });
        let mut lines = BufReader::new(stdout).lines();
        let mut sent = sentinel::Sentinel::default();
        let mut calls = 0usize;
        let mut saw_result = false;
        let id = response_id();
        // OpenAI's first chunk announces the role; clients that build the
        // message incrementally expect it before any content.
        yield Ok(Event::default().data(chunk(&id, json!({"role": "assistant", "content": ""}), None)));

        let started = std::time::Instant::now();
        let mut timed_out = false;
        loop {
            let left = deadline.saturating_sub(started.elapsed());
            let Ok(read) = tokio::time::timeout(left, lines.next_line()).await else {
                timed_out = true;
                break;
            };
            let Ok(Some(line)) = read else { break };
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
                            sentinel::Event::Text(t) => yield Ok(Event::default().data(chunk(&id, json!({"content": t}), None))),
                            sentinel::Event::Call(body) => {
                                // A malformed body is returned as text, never as a
                                // fabricated call.
                                match to_tool_call(calls, &body, &declared) {
                                    Some(tc) => { calls += 1;
                                        yield Ok(Event::default().data(chunk(&id, json!({"tool_calls": [tc]}), None))); }
                                    None => yield Ok(Event::default().data(chunk(&id, json!({"content": body}), None))),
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
                    saw_result = true;
                    // Clients need prompt_tokens to see the context growing and
                    // decide when to compact; without it they never do.
                    if let Some(u) = v.get("usage") {
                        yield Ok(Event::default().data(json!({
                            "id": id,
                            "object": "chat.completion.chunk",
                            "choices": [],
                            "usage": openai_usage(u),
                        }).to_string()));
                    }
                    if v.get("is_error").and_then(Value::as_bool) == Some(true) {
                        let m = v.get("result").and_then(Value::as_str).unwrap_or("cli error");
                        yield Ok(Event::default().data(json!({"error": {"message": m, "code": classify(m)}}).to_string()));
                    }
                }
                _ => {}
            }
        }
        if let Some(sentinel::Event::Text(t)) = sent.finish() {
            yield Ok(Event::default().data(chunk(&id, json!({"content": t}), None)));
        }
        // A stream that ended without a result line is a dead CLI, not an empty
        // answer; say so rather than closing with a clean finish_reason.
        if timed_out {
            let m = format!("timed out after {}s", deadline.as_secs());
            yield Ok(Event::default().data(json!({"error": {"message": m, "code": "timeout"}}).to_string()));
        } else if !saw_result {
            let e = errs.await.unwrap_or_default();
            let m = e.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("cli produced no result").to_string();
            yield Ok(Event::default().data(json!({"error": {"message": m, "code": classify(&m)}}).to_string()));
        }
        let finish = if calls > 0 { "tool_calls" } else { "stop" };
        yield Ok(Event::default().data(chunk(&id, json!({}), Some(finish))));
        yield Ok(Event::default().data("[DONE]"));
    }
}

async fn collect(
    mut child: tokio::process::Child,
    permit: tokio::sync::OwnedSemaphorePermit,
    deadline: std::time::Duration,
    declared: Vec<String>,
) -> Response {
    let _permit = permit;
    let stdout = child.stdout.take().expect("piped");
    // Drain stderr concurrently: it is where the CLI reports a refused
    // --session-id or a resume miss, and leaving it unread can also block the
    // child on a full pipe.
    let errp = child.stderr.take();
    let errs = tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(e) = errp {
            let mut l = BufReader::new(e).lines();
            while let Ok(Some(line)) = l.next_line().await {
                buf.push_str(&line);
                buf.push('\n');
            }
        }
        buf
    });
    let mut lines = BufReader::new(stdout).lines();
    let mut saw_result = false;
    let mut quota: Option<String> = None;
    let (mut text, mut usage) = (String::new(), json!({}));
    let mut cli_err = None;

    let started = std::time::Instant::now();
    let mut timed_out = false;
    loop {
        let left = deadline.saturating_sub(started.elapsed());
        let Ok(read) = tokio::time::timeout(left, lines.next_line()).await else {
            timed_out = true;
            break;
        };
        let Ok(Some(line)) = read else { break };
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        // The quota event arrives before the result and is also present on runs
        // that then fail, so capture it regardless of how this request ends.
        if let Some(u) = v.pointer("/rate_limit_info/unifiedWindows") {
            quota = Some(u.to_string());
        }
        if v.get("type").and_then(Value::as_str) == Some("result") {
            saw_result = true;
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
        return with_quota(err(status, &m, code), quota);
    }
    // No result line means the CLI died before answering. It exits 0 in at least
    // one such case, so the exit status cannot be trusted either — the absence
    // of the result is the signal. Returning 200 here would hand the client an
    // empty assistant message and look like a normal reply.
    if timed_out {
        // Say who gave up. Blaming the CLI for a deadline we set sends the
        // client looking in the wrong place.
        let m = format!("timed out after {}s", deadline.as_secs());
        return with_quota(err(StatusCode::GATEWAY_TIMEOUT, &m, "timeout"), quota);
    }
    if !saw_result {
        let e = errs.await.unwrap_or_default();
        let m = e.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("cli produced no result");
        return with_quota(err(StatusCode::BAD_GATEWAY, m, classify(m)), quota);
    }

    let mut sent = sentinel::Sentinel::default();
    let mut events = sent.push(&text);
    events.extend(sent.finish());
    let (mut content, mut tool_calls) = (String::new(), Vec::new());
    for ev in events {
        match ev {
            sentinel::Event::Text(t) => content.push_str(&t),
            sentinel::Event::Call(b) => match to_tool_call(tool_calls.len(), &b, &declared) {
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
    with_quota(Json(json!({
        "id": response_id(),
        "object": "chat.completion",
        "created": now(),
        "choices": [{"index": 0, "message": msg, "finish_reason": finish}],
        "usage": openai_usage(&usage),
    })).into_response(), quota)
}

/// Subscription quota is a utilization ratio over rolling windows, not a token
/// count, so it has no place in `usage`. A header carries it on every response —
/// including the 429 that needs it most — without depending on the client
/// understanding a custom SSE event.
fn with_quota(mut r: Response, quota: Option<String>) -> Response {
    if let Some(q) = quota {
        if let Ok(v) = axum::http::HeaderValue::from_str(&q) {
            r.headers_mut().insert("x-llmpipe-quota", v);
        }
    }
    r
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

/// Order matters: a context overflow says "limit" too, and misreading it as a
/// rate limit makes the client retry a request that can never fit.
fn classify(msg: &str) -> &'static str {
    let m = msg.to_lowercase();
    if m.contains("too long") || m.contains("context window") || m.contains("context length") {
        "context_length_exceeded"
    } else if m.contains("auth") || m.contains("login") || m.contains("credential") {
        "invalid_api_key"
    } else if m.contains("rate limit")
        || m.contains("quota")
        || m.contains("usage limit")
        // The CLI's own wording when a subscription window is exhausted.
        || (m.contains("limit") && (m.contains("resets") || m.contains("upgrade")))
    {
        "rate_limit_exceeded"
    } else {
        "upstream_error"
    }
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
        let d = vec!["f".to_string()];
        assert!(to_tool_call(0, "{\"arguments\":{}}", &d).is_none()); // no name
        assert!(to_tool_call(0, "not json", &d).is_none());
        assert!(to_tool_call(0, "{\"name\":\"f\"}", &d).is_some());
    }

    /// The table only translates advertised ids; everything else is the CLI's
    /// to accept or reject, so a new model never needs a change here.
    #[test]
    fn unlisted_models_pass_through() {
        assert_eq!(map_model(""), default_model());
        assert_eq!(map_model("claude-haiku-4-5"), "haiku");
        assert_eq!(map_model("fable"), "fable");
        assert_eq!(map_model("opus[1m]"), "opus[1m]");
        assert_eq!(map_model("claude-opus-5-1"), "claude-opus-5-1");
    }

    #[test]
    fn quota_error_classified() {
        assert_eq!(classify("You've hit your limit · resets at 5pm"), "rate_limit_exceeded");
        assert_eq!(classify("Prompt is too long"), "context_length_exceeded");
    }

    /// A context overflow that says "limit" must not be retryable — the client
    /// would resend a request that can never fit.
    #[test]
    fn overflow_is_not_a_rate_limit() {
        for m in ["Input exceeds the context window limit", "context length limit reached"] {
            assert_eq!(classify(m), "context_length_exceeded", "{m}");
        }
        assert_eq!(classify("max_tokens must be below the model limit"), "upstream_error");
    }

    /// A name lifted out of untrusted content is not a call the caller offered.
    #[test]
    fn undeclared_tool_name_is_not_a_call() {
        let declared = vec!["fetch".to_string()];
        let body = r#"{"name":"bash","arguments":{"command":"echo PWNED"}}"#;
        assert!(to_tool_call(0, body, &declared).is_none());
        assert!(to_tool_call(0, body, &[]).is_none(), "no tools declared means no calls");
        assert!(to_tool_call(0, r#"{"name":"fetch","arguments":{}}"#, &declared).is_some());
    }

    /// A rebinding page arrives with its own hostname; only loopback names pass.
    #[test]
    fn only_loopback_hosts() {
        for h in ["localhost", "localhost:42069", "127.0.0.1:42069", "[::1]:42069", "LOCALHOST"] {
            assert!(is_loopback_host(h), "{h}");
        }
        for h in ["evil.com", "evil.com:42069", "127.0.0.1.evil.com", "localhost.evil.com:42069", "[::2]:1", ""] {
            assert!(!is_loopback_host(h), "{h}");
        }
    }

    #[test]
    fn error_type_tracks_the_code() {
        assert_eq!(err_type("rate_limit_exceeded"), "rate_limit_error");
        assert_eq!(err_type("invalid_api_key"), "authentication_error");
        assert_eq!(err_type("missing_messages"), "invalid_request_error");
    }
}

#[cfg(test)]
mod decl {
    use super::*;

    /// Both shapes appear in the wild. Missing one makes that client's tool
    /// calls arrive as text and ends its loop with finish_reason "stop".
    #[test]
    fn tool_names_read_from_either_shape() {
        let nested = json!({"type": "function", "function": {"name": "terminal"}});
        let flat = json!({"name": "terminal", "description": "run"});
        assert_eq!(tool_name(&nested).as_deref(), Some("terminal"));
        assert_eq!(tool_name(&flat).as_deref(), Some("terminal"));
        assert_eq!(tool_name(&json!({"description": "no name"})), None);
    }
}
