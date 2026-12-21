//! OpenAI wire shapes over whichever CLI the model prefix names.
//!
//! Each backend reduces its CLI's output to `backend::Out`; everything here —
//! timeout, stderr, tool-call assembly, quota, usage, error mapping — reads only
//! that, so it is written once for every backend.

use crate::backend::{self, Out};
use crate::route::{self, Backend};
use crate::{sentinel, State};
use axum::{
    extract::{Json, State as St},
    http::{HeaderMap, StatusCode},
    response::{sse::{Event, Sse}, IntoResponse, Response},
};
use futures::stream::Stream;
use serde_json::{json, Value};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader, Lines};
use tokio::process::{ChildStderr, ChildStdout};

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

/// What `/v1/models` advertises for codex when it is installed. Passed through
/// as-is, so an unlisted codex model works the same way.
const CODEX_MODELS: &[&str] = &["codex/gpt-6.2-sol", "codex/gpt-6-astra", "codex/gpt-5.6-luna"];

/// What `/v1/models` advertises for agy when it is installed. Passed through
/// as-is, so an unlisted agy model works the same way.
const AGY_MODELS: &[&str] = &[
    "agy/gemini-4-carbon-low",
    "agy/gemini-4-carbon-medium",
    "agy/gemini-4-neon-medium",
    "agy/gemini-4-hydrogen-low",
];

const CLAUDE_REASONING_EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const CODEX_REASONING_EFFORTS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const AGY_REASONING_EFFORTS: &[&str] = &["none", "low", "medium", "high", "xhigh", "max"];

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
    let codex = if state.codex.is_some() { CODEX_MODELS } else { &[] };
    let agy = if state.agy.is_some() { AGY_MODELS } else { &[] };
    let ids = MODELS
        .iter()
        .map(|(id, _)| *id)
        .chain(codex.iter().copied())
        .chain(agy.iter().copied());
    Json(json!({
        "object": "list",
        "data": ids.map(|id| json!({
            "id": id, "object": "model", "owned_by": "llmpipe",
            "supported_parameters": ["tools", "tool_choice", "stream", "reasoning_effort"],
        })).collect::<Vec<_>>()
    })).into_response()
}

const AGY_QUOTA_TTL: std::time::Duration = std::time::Duration::from_secs(60);

pub async fn status(St(state): St<Arc<State>>, headers: HeaderMap) -> Response {
    if let Some(e) = authorized(&state, &headers) {
        return e;
    }

    let in_use = |b: Backend| state.max_concurrent.saturating_sub(state.slots.available(b));

    let claude_logged_in = std::env::var("CLAUDE_CODE_OAUTH_TOKEN")
        .ok()
        .filter(|v| !v.is_empty())
        .is_some();
    let claude_quota = state.claude_quota.lock().unwrap_or_else(|e| e.into_inner()).clone();

    let (codex_installed, codex_logged_in, codex_home, codex_quota) = match &state.codex {
        Some(c) => {
            let home = c.home.clone();
            let quota = tokio::task::spawn_blocking(move || crate::codex::latest_rate_limits(&home))
                .await
                .ok()
                .flatten();
            (true, crate::codex::logged_in(&c.home), Some(c.home.as_str()), quota)
        }
        None => (false, false, None, None),
    };

    let (agy_installed, agy_logged_in, agy_project, agy_quota) = match &state.agy {
        Some(a) => {
            let cached = {
                let cache = state.agy_quota_cache.lock().await;
                match cache.as_ref() {
                    Some((ts, val)) if ts.elapsed() < AGY_QUOTA_TTL => Some(val.clone()),
                    _ => None,
                }
            };
            let quota = match cached {
                Some(val) => val,
                None => {
                    let fresh = crate::agy::fetch_usage().await;
                    *state.agy_quota_cache.lock().await =
                        Some((std::time::Instant::now(), fresh.clone()));
                    fresh
                }
            };
            (true, quota.is_some(), Some(a.project.as_str()), quota)
        }
        None => (false, false, None, None),
    };

    Json(json!({
        "port": state.port,
        "max_concurrent": state.max_concurrent,
        "backends": {
            "claude": {
                "installed": true,
                "logged_in": claude_logged_in,
                "in_use": in_use(Backend::Claude),
                "max_concurrent": state.max_concurrent,
                "quota": claude_quota,
            },
            "codex": {
                "installed": codex_installed,
                "logged_in": codex_logged_in,
                "in_use": in_use(Backend::Codex),
                "max_concurrent": state.max_concurrent,
                "home": codex_home,
                "quota": codex_quota,
            },
            "agy": {
                "installed": agy_installed,
                "logged_in": agy_logged_in,
                "in_use": in_use(Backend::Agy),
                "max_concurrent": state.max_concurrent,
                "project": agy_project,
                "quota": agy_quota,
            },
        },
    }))
    .into_response()
}

fn record_claude_quota(state: &State, raw: &str) {
    if let Ok(v) = serde_json::from_str::<Value>(raw) {
        *state.claude_quota.lock().unwrap_or_else(|e| e.into_inner()) = Some(v);
    }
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
        "upstream_error" | "spawn_failed" | "write_failed" | "timeout" | "backend_unavailable"
        | "agent_action_refused" => "server_error",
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
    let (backend, model) = match route::route(body.get("model").and_then(Value::as_str).unwrap_or("")) {
        Ok((Backend::Claude, m)) => (Backend::Claude, map_model(m)),
        Ok((Backend::Codex, _)) if state.codex.is_none() => {
            return err(StatusCode::NOT_IMPLEMENTED, "codex is not installed", "backend_unavailable")
        }
        Ok((Backend::Codex, m)) => (Backend::Codex, m),
        Ok((Backend::Agy, _)) if state.agy.is_none() => {
            return err(StatusCode::NOT_IMPLEMENTED, "agy is not installed", "backend_unavailable")
        }
        Ok((Backend::Agy, m)) => (Backend::Agy, m),
        Err(m) => return err(StatusCode::BAD_REQUEST, &m, "model_not_found"),
    };
    let effort = match parse_reasoning_effort(&body, backend) {
        Ok(e) => e,
        Err(m) => return err(StatusCode::BAD_REQUEST, &m, "invalid_reasoning_effort"),
    };
    let Ok(permit) = state.slots.for_backend(backend).acquire_owned().await else {
        return err(StatusCode::SERVICE_UNAVAILABLE, "shutting down", "unavailable");
    };
    let prepared = match crate::multimodal::prepare(messages, backend).await {
        Ok(p) => p,
        Err((m, code)) => return err(StatusCode::BAD_REQUEST, &m, code),
    };
    let streaming = body.get("stream").and_then(Value::as_bool).unwrap_or(false);

    let (mut child, prompt) = match backend.spawn(model, messages, &prepared, &tools, effort, &state) {
        Ok(c) => c,
        Err(e) => return err(StatusCode::BAD_GATEWAY, &format!("spawn failed: {e}"), "spawn_failed"),
    };
    if let Err(e) = backend::feed(&mut child.child, &prompt).await {
        return err(StatusCode::BAD_GATEWAY, &format!("write failed: {e}"), "write_failed");
    }

    // Take the pipes here, eagerly: the SSE generator body does not run until
    // the first poll, and anything left owned by it can be dropped first.
    let out = child.child.stdout.take().expect("piped");
    let reader = Reader { lines: BufReader::new(out).lines(), backend, queue: Default::default(),
        started: std::time::Instant::now(), deadline: state.timeout };
    let errs = drain(child.child.stderr.take(), streaming);
    if streaming {
        Sse::new(stream(child, reader, errs, permit, declared, state)).into_response()
    } else {
        collect(child, reader, errs, permit, declared, state).await
    }
}

/// Parse OpenAI top-level `reasoning_effort` or OpenRouter nested `reasoning.effort`
/// and validate it against what the target backend accepts.
fn parse_reasoning_effort(body: &Value, backend: Backend) -> Result<Option<&str>, String> {
    let raw = body
        .get("reasoning_effort")
        .filter(|v| !v.is_null())
        .or_else(|| body.pointer("/reasoning/effort").filter(|v| !v.is_null()));
    let Some(val) = raw else {
        return Ok(None);
    };
    let Some(s) = val.as_str() else {
        return Err("reasoning_effort must be a string".into());
    };
    let allowed = match backend {
        Backend::Claude => CLAUDE_REASONING_EFFORTS,
        Backend::Codex => CODEX_REASONING_EFFORTS,
        Backend::Agy => AGY_REASONING_EFFORTS,
    };
    if allowed.contains(&s) {
        Ok(Some(s))
    } else {
        Err(format!("invalid reasoning_effort `{s}`; expected one of {}", allowed.join(", ")))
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

/// What the read loop sees next.
enum Step {
    Out(Out),
    TimedOut,
    /// stdout closed.
    Eof,
}

/// A backend's stdout as `Out`s, under one deadline for the whole request.
struct Reader {
    lines: Lines<BufReader<ChildStdout>>,
    backend: Backend,
    queue: std::collections::VecDeque<Out>,
    started: std::time::Instant,
    deadline: std::time::Duration,
}

impl Reader {
    async fn next(&mut self, child: &mut backend::Proc) -> Step {
        loop {
            if let Some(o) = self.queue.pop_front() {
                return Step::Out(o);
            }
            let left = self.deadline.saturating_sub(self.started.elapsed());
            let Ok(read) = tokio::time::timeout(left, self.lines.next_line()).await else {
                return Step::TimedOut;
            };
            let Ok(Some(line)) = read else { return Step::Eof };
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            child.observe(self.backend, &v);
            self.queue.extend(self.backend.parse(&v));
        }
    }
}

/// Kept, not just echoed: if the CLI dies without answering, its last stderr
/// line is the only explanation the client can be given. Draining also keeps
/// the child from blocking on a full pipe.
fn drain(stderr: Option<ChildStderr>, echo: bool) -> tokio::task::JoinHandle<String> {
    tokio::spawn(async move {
        let mut buf = String::new();
        if let Some(e) = stderr {
            let mut l = BufReader::new(e).lines();
            while let Ok(Some(x)) = l.next_line().await {
                if echo {
                    eprintln!("[cli-stderr] {x}");
                }
                buf.push_str(&x);
                buf.push('\n');
            }
        }
        buf
    })
}

/// The last non-empty stderr line of a CLI that ended without a terminal event.
async fn last_words(errs: tokio::task::JoinHandle<String>) -> String {
    let e = errs.await.unwrap_or_default();
    e.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("cli produced no result").to_string()
}

fn refusal(kind: &str) -> String {
    format!("the CLI tried to act (`{kind}` item); llmpipe serves it as a model only, so the request was stopped")
}

fn stream(
    mut child: backend::Proc,
    mut rd: Reader,
    errs: tokio::task::JoinHandle<String>,
    permit: tokio::sync::OwnedSemaphorePermit,
    declared: Vec<String>,
    state: Arc<State>,
) -> impl Stream<Item = Result<Event, std::convert::Infallible>> {
    async_stream::stream! {
        // `child` is held so its group is killed when the client disconnects mid-stream.
        let _permit = permit;
        let mut sent = sentinel::Sentinel::default();
        let mut calls = 0usize;
        let mut ended = false;
        let mut refused = None;
        let mut timed_out = false;
        let id = response_id();
        // OpenAI's first chunk announces the role; clients that build the
        // message incrementally expect it before any content.
        yield Ok(Event::default().data(chunk(&id, json!({"role": "assistant", "content": ""}), None)));

        loop {
            let o = match rd.next(&mut child).await {
                Step::Out(o) => o,
                Step::TimedOut => { timed_out = true; break }
                Step::Eof => break,
            };
            match o {
                Out::Text(text) => {
                    for ev in sent.push(&text) {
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
                // Surfaced so clients can back off.
                Out::Quota(q) => {
                    record_claude_quota(&state, &q);
                    yield Ok(Event::default().event("llmpipe.quota").data(q));
                }
                // Clients need prompt_tokens to see the context growing and
                // decide when to compact; without it they never do.
                Out::Usage(u) => yield Ok(Event::default().data(json!({
                    "id": id,
                    "object": "chat.completion.chunk",
                    "choices": [],
                    "usage": u,
                }).to_string())),
                // A terminal event ends the read: a command the CLI backgrounded
                // can hold stdout open long after the turn is over.
                Out::Done => {
                    child.commit_session();
                    ended = true;
                    break;
                }
                Out::Failed(m) => {
                    ended = true;
                    yield Ok(Event::default().data(json!({"error": {"message": m, "code": classify(&m)}}).to_string()));
                    break;
                }
                Out::Refused(kind) => {
                    child.kill();
                    refused = Some(kind);
                    break;
                }
            }
        }
        if let Some(sentinel::Event::Text(t)) = sent.finish() {
            yield Ok(Event::default().data(chunk(&id, json!({"content": t}), None)));
        }
        // A stream that ended without a terminal event is a dead CLI, not an
        // empty answer; say so rather than closing with a clean finish_reason.
        if let Some(kind) = refused {
            yield Ok(Event::default().data(json!({"error": {"message": refusal(&kind), "code": "agent_action_refused"}}).to_string()));
        } else if timed_out {
            let m = format!("timed out after {}s", rd.deadline.as_secs());
            yield Ok(Event::default().data(json!({"error": {"message": m, "code": "timeout"}}).to_string()));
        } else if !ended {
            let m = last_words(errs).await;
            yield Ok(Event::default().data(json!({"error": {"message": m, "code": classify(&m)}}).to_string()));
        }
        let finish = if calls > 0 { "tool_calls" } else { "stop" };
        yield Ok(Event::default().data(chunk(&id, json!({}), Some(finish))));
        yield Ok(Event::default().data("[DONE]"));
    }
}

async fn collect(
    mut child: backend::Proc,
    mut rd: Reader,
    errs: tokio::task::JoinHandle<String>,
    permit: tokio::sync::OwnedSemaphorePermit,
    declared: Vec<String>,
    state: Arc<State>,
) -> Response {
    let _permit = permit;
    let mut ended = false;
    let mut quota: Option<String> = None;
    let (mut text, mut usage) = (String::new(), None);
    let mut cli_err = None;
    let mut timed_out = false;
    loop {
        match rd.next(&mut child).await {
            Step::Out(Out::Text(t)) => text.push_str(&t),
            Step::Out(Out::Usage(u)) => usage = Some(u),
            Step::Out(Out::Quota(q)) => {
                record_claude_quota(&state, &q);
                quota = Some(q);
            }
            // Terminal: stop here rather than wait for EOF, which a backgrounded
            // command holding stdout would postpone until the deadline.
            Step::Out(Out::Done) => {
                child.commit_session();
                ended = true;
                break;
            }
            Step::Out(Out::Failed(m)) => { ended = true; cli_err = Some(m); break }
            Step::Out(Out::Refused(kind)) => {
                child.kill();
                return with_quota(err(StatusCode::BAD_GATEWAY, &refusal(&kind), "agent_action_refused"), quota);
            }
            Step::TimedOut => { timed_out = true; break }
            Step::Eof => break,
        }
    }
    if let Some(m) = cli_err {
        let code = classify(&m);
        let status = if code == "rate_limit_exceeded" { StatusCode::TOO_MANY_REQUESTS } else { StatusCode::BAD_GATEWAY };
        return with_quota(err(status, &m, code), quota);
    }
    if timed_out {
        // Say who gave up. Blaming the CLI for a deadline we set sends the
        // client looking in the wrong place.
        let m = format!("timed out after {}s", rd.deadline.as_secs());
        return with_quota(err(StatusCode::GATEWAY_TIMEOUT, &m, "timeout"), quota);
    }
    // No terminal event means the CLI died before answering. Both CLIs exit 0
    // in such cases, so the exit status cannot be trusted either. Returning 200
    // here would hand the client an empty assistant message and look like a
    // normal reply.
    if !ended {
        let m = last_words(errs).await;
        return with_quota(err(StatusCode::BAD_GATEWAY, &m, classify(&m)), quota);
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
    let usage = usage.unwrap_or_else(|| json!({"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}));
    with_quota(Json(json!({
        "id": response_id(),
        "object": "chat.completion",
        "created": now(),
        "choices": [{"index": 0, "message": msg, "finish_reason": finish}],
        "usage": usage,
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
        assert_eq!(err_type("invalid_reasoning_effort"), "invalid_request_error");
        assert_eq!(err_type("unsupported_modality"), "invalid_request_error");
        assert_eq!(err_type("invalid_attachment"), "invalid_request_error");
        assert_eq!(err_type("agent_action_refused"), "server_error");
    }

    #[test]
    fn reasoning_effort_parses_top_level_and_nested() {
        for e in ["low", "medium", "high", "xhigh", "max"] {
            assert_eq!(parse_reasoning_effort(&json!({"reasoning_effort": e}), Backend::Claude).unwrap(), Some(e));
            assert_eq!(parse_reasoning_effort(&json!({"reasoning": {"effort": e}}), Backend::Claude).unwrap(), Some(e));
        }
        for e in ["none", "minimal", "low", "medium", "high", "xhigh", "max"] {
            assert_eq!(parse_reasoning_effort(&json!({"reasoning_effort": e}), Backend::Codex).unwrap(), Some(e));
            assert_eq!(parse_reasoning_effort(&json!({"reasoning": {"effort": e}}), Backend::Codex).unwrap(), Some(e));
        }
        for e in ["none", "low", "medium", "high", "xhigh", "max"] {
            assert_eq!(parse_reasoning_effort(&json!({"reasoning_effort": e}), Backend::Agy).unwrap(), Some(e));
            assert_eq!(parse_reasoning_effort(&json!({"reasoning": {"effort": e}}), Backend::Agy).unwrap(), Some(e));
        }
        assert!(parse_reasoning_effort(&json!({"reasoning_effort": "minimal"}), Backend::Agy).is_err());
        assert!(parse_reasoning_effort(&json!({"reasoning": {"effort": "minimal"}}), Backend::Agy).is_err());
        for e in ["none", "minimal"] {
            assert!(parse_reasoning_effort(&json!({"reasoning_effort": e}), Backend::Claude).is_err(), "{e}");
            assert!(parse_reasoning_effort(&json!({"reasoning": {"effort": e}}), Backend::Claude).is_err(), "{e}");
        }
        assert_eq!(
            parse_reasoning_effort(&json!({"reasoning_effort": "low", "reasoning": {"effort": "high"}}), Backend::Claude).unwrap(),
            Some("low")
        );
        assert_eq!(
            parse_reasoning_effort(&json!({"reasoning_effort": null, "reasoning": {"effort": "medium"}}), Backend::Codex).unwrap(),
            Some("medium")
        );
    }

    #[test]
    fn reasoning_effort_absent_or_null_is_none() {
        for backend in [Backend::Claude, Backend::Codex, Backend::Agy] {
            assert_eq!(parse_reasoning_effort(&json!({}), backend).unwrap(), None);
            assert_eq!(parse_reasoning_effort(&json!({"reasoning_effort": null}), backend).unwrap(), None);
            assert_eq!(parse_reasoning_effort(&json!({"reasoning": {"effort": null}}), backend).unwrap(), None);
            assert_eq!(parse_reasoning_effort(&json!({"reasoning": {}}), backend).unwrap(), None);
        }
    }

    #[test]
    fn reasoning_effort_rejects_invalid_and_non_string() {
        for backend in [Backend::Claude, Backend::Codex, Backend::Agy] {
            for bad in [
                json!({"reasoning_effort": "HIGH"}),
                json!({"reasoning_effort": "ultra"}),
                json!({"reasoning_effort": ""}),
                json!({"reasoning_effort": 3}),
                json!({"reasoning_effort": true}),
                json!({"reasoning": {"effort": "bogus"}}),
                json!({"reasoning": {"effort": 42}}),
            ] {
                assert!(parse_reasoning_effort(&bad, backend).is_err(), "{backend:?} {bad}");
            }
        }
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
