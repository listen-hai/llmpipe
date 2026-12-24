//! OpenAI wire shapes over whichever CLI the model prefix names.
//!
//! Each backend reduces its CLI's output to `providers::Out`; everything here —
//! timeout, stderr, tool-call assembly, quota, usage, error mapping — reads only
//! that, so it is written once for every backend.

use crate::protocol::{multimodal, sentinel};
use crate::providers::{self, agy, codex, Backend, Out, Proc};
use crate::State;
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

/// Map a Claude model id (or empty `claude/` suffix) to its CLI alias.
fn map_model(requested: &str) -> &str {
    if requested.is_empty() {
        return "sonnet";
    }
    MODELS
        .iter()
        .find(|(id, _)| *id == requested)
        .map(|(_, a)| *a)
        .unwrap_or(requested)
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Every endpoint that reveals the gateway exists is behind the token, not just
/// the one that spends quota.
fn authorized(state: &State, headers: &HeaderMap) -> Option<Response> {
    let want = state.token.as_ref()?;
    let got = headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
    let token = got
        .get(..7)
        .filter(|p| p.eq_ignore_ascii_case("bearer "))
        .map(|_| &got[7..]);
    let ok = token.is_some_and(|t| ct_eq(t.as_bytes(), want.as_bytes()));
    (!ok).then(|| err(StatusCode::UNAUTHORIZED, "bad token", "invalid_api_key"))
}

/// Auth middleware wired on protected routes so unauthenticated callers are
/// rejected before Axum buffers or parses up to 32 MiB JSON bodies.
pub async fn require_auth(
    St(state): St<Arc<State>>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    if let Some(e) = authorized(&state, req.headers()) {
        return e;
    }
    next.run(req).await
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

fn model_entry(
    id: &str,
    context_length: u64,
    supported_parameters: &[&str],
    input_modalities: &[&str],
) -> Value {
    json!({
        "id": id,
        "object": "model",
        "owned_by": "llmpipe",
        "context_length": context_length,
        "supported_parameters": supported_parameters,
        "architecture": {
            "input_modalities": input_modalities,
        },
        "pricing": {
            "prompt": "0",
            "completion": "0",
        },
    })
}

fn backend_enabled(state: &State, b: Backend) -> bool {
    match b {
        Backend::Claude => state.claude_enabled,
        Backend::Codex => state.codex.is_some(),
        Backend::Agy => state.agy.is_some(),
    }
}

fn append_alias_models(
    data: &mut Vec<Value>,
    seen: &mut std::collections::HashSet<String>,
    routing: &providers::routing::RoutingConfig,
    is_enabled: impl Fn(Backend) -> bool,
) {
    for alias in routing.aliases.keys() {
        if seen.contains(alias) {
            continue;
        }
        let target = routing.resolve_alias(alias);
        let Ok((backend, _)) = providers::route(target) else {
            continue;
        };
        if !is_enabled(backend) {
            continue;
        }
        let spec = backend.spec();
        seen.insert(alias.clone());
        data.push(model_entry(
            alias,
            backend.default_context_for(target),
            spec.supported_parameters,
            spec.input_modalities,
        ));
    }
}

/// On-demand refresh of discovered models and `agy` quota across enabled
/// backends, serialized under `state.refresh_lock`. Runs `codex` discovery and
/// the `agy` refresh (`agy usage` + `agy models` under a single `agy` slot)
/// concurrently.
async fn refresh_models(state: &State) {
    let _guard = state.refresh_lock.lock().await;

    let codex_fut = async {
        if let Some(c) = &state.codex {
            let (catalog, models) = codex::discover_models(&c.home).await;
            if let Some(cat) = catalog {
                *c.catalog.write().unwrap_or_else(|e| e.into_inner()) = Some(cat);
            }
            if !models.is_empty() {
                state
                    .model_cache
                    .set(Backend::Codex, c.cli_version.clone(), models)
                    .await;
            }
        }
    };

    let agy_fut = async {
        if let Some(a) = &state.agy {
            let agy_sem = state.slots.for_backend(Backend::Agy);
            // Never spawn `agy` subprocesses while an `agy` chat turn is running
            // (concurrent `agy` processes deadlock on its local store).
            if let Ok(_permit) = agy_sem.try_acquire_owned() {
                if let Some(fresh) = agy::fetch_usage().await {
                    *state.agy_quota_cache.lock().await = Some(fresh);
                    a.logged_in.store(true, std::sync::atomic::Ordering::Relaxed);
                }
                let models = agy::discover_models().await;
                if !models.is_empty() {
                    a.logged_in.store(true, std::sync::atomic::Ordering::Relaxed);
                    state
                        .model_cache
                        .set(Backend::Agy, a.cli_version.clone(), models)
                        .await;
                }
            }
        }
    };

    tokio::join!(codex_fut, agy_fut);
}

pub async fn models(St(state): St<Arc<State>>) -> Response {
    // supported_parameters is deliberately short and honest: temperature, top_p,
    // seed, n and logprobs have no CLI equivalent, so we advertise their absence
    // instead of silently ignoring them.
    let mut data: Vec<Value> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for &b in Backend::ALL {
        if !backend_enabled(&state, b) {
            continue;
        }
        let spec = b.spec();
        let cached = state.model_cache.get(b).await;
        if cached.is_empty() {
            for &id in spec.default_models {
                seen.insert(id.to_string());
                data.push(model_entry(
                    id,
                    b.default_context_for(id),
                    spec.supported_parameters,
                    spec.input_modalities,
                ));
            }
        } else {
            for m in &cached {
                seen.insert(m.id.clone());
                data.push(model_entry(
                    &m.id,
                    m.context_length.unwrap_or_else(|| b.default_context_for(&m.id)),
                    spec.supported_parameters,
                    spec.input_modalities,
                ));
            }
        }
    }

    let routing = state.routing.snapshot().await;
    append_alias_models(&mut data, &mut seen, &routing, |b| backend_enabled(&state, b));

    Json(json!({
        "object": "list",
        "data": data,
    }))
    .into_response()
}

pub async fn get_routing(St(state): St<Arc<State>>) -> Response {
    Json(state.routing.snapshot().await).into_response()
}

pub async fn put_routing(
    St(state): St<Arc<State>>,
    body: Result<Json<providers::routing::RoutingConfig>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let Json(next) = match body {
        Ok(b) => b,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e.body_text(), "invalid_request"),
    };
    match state.routing.replace(next.clone()).await {
        Ok(()) => Json(next).into_response(),
        Err(providers::routing::ReplaceError::Invalid(msg)) => {
            err(StatusCode::BAD_REQUEST, &msg, "invalid_routing_config")
        }
        Err(providers::routing::ReplaceError::Persist(msg)) => {
            err(StatusCode::INTERNAL_SERVER_ERROR, &msg, "routing_persist_failed")
        }
    }
}

pub async fn status(St(state): St<Arc<State>>) -> Response {
    build_status(&state).await
}

pub async fn status_refresh(St(state): St<Arc<State>>) -> Response {
    refresh_models(&state).await;
    build_status(&state).await
}

async fn build_status(state: &State) -> Response {
    let in_use = |b: Backend| state.slots.limit(b).saturating_sub(state.slots.available(b));

    let claude_installed = state.claude_enabled;
    let claude_logged_in = claude_installed
        && std::env::var("CLAUDE_CODE_OAUTH_TOKEN")
            .ok()
            .filter(|v| !v.is_empty())
            .is_some();
    let claude_quota = state.claude_quota.lock().unwrap_or_else(|e| e.into_inner()).clone();

    let (codex_installed, codex_logged_in, codex_home, codex_quota) = match &state.codex {
        Some(c) => {
            let home = c.home.clone();
            let quota = tokio::task::spawn_blocking(move || codex::latest_rate_limits(&home))
                .await
                .ok()
                .flatten();
            (true, codex::logged_in(&c.home), Some(c.home.as_str()), quota)
        }
        None => (false, false, None, None),
    };

    let (agy_installed, agy_logged_in, agy_project, agy_quota) = match &state.agy {
        Some(a) => {
            let quota = state.agy_quota_cache.lock().await.clone();
            let logged_in =
                a.logged_in.load(std::sync::atomic::Ordering::Relaxed) || quota.is_some();
            (true, logged_in, Some(a.project.as_str()), quota)
        }
        None => (false, false, None, None),
    };

    Json(json!({
        "port": state.port,
        "max_concurrent": state.max_concurrent,
        "backends": {
            "claude": {
                "installed": claude_installed,
                "logged_in": claude_logged_in,
                "in_use": in_use(Backend::Claude),
                "max_concurrent": state.slots.limit(Backend::Claude),
                "quota": claude_quota,
            },
            "codex": {
                "installed": codex_installed,
                "logged_in": codex_logged_in,
                "in_use": in_use(Backend::Codex),
                "max_concurrent": state.slots.limit(Backend::Codex),
                "home": codex_home,
                "quota": codex_quota,
            },
            "agy": {
                "installed": agy_installed,
                "logged_in": agy_logged_in,
                "in_use": in_use(Backend::Agy),
                "max_concurrent": state.slots.limit(Backend::Agy),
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
    // Initialized once via `OnceLock`: the value never changes for the life of the process.
    static DEFAULT: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    DEFAULT.get_or_init(|| std::env::var("LLMPIPE_MODEL").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "sonnet".into()))
}

/// OpenAI clients branch on `type`, not just the HTTP status.
fn err_type(code: &str) -> &'static str {
    match code {
        "rate_limit_exceeded" => "rate_limit_error",
        "invalid_api_key" => "authentication_error",
        "upstream_error" | "spawn_failed" | "write_failed" | "timeout" | "backend_unavailable"
        | "agent_action_refused" | "unavailable" | "routing_persist_failed" => "server_error",
        "forbidden_host" => "permission_error",
        _ => "invalid_request_error",
    }
}

fn err(status: StatusCode, msg: &str, code: &str) -> Response {
    (status, Json(json!({"error": {"message": msg, "type": err_type(code), "code": code}}))).into_response()
}

fn sse_err(msg: &str, code: &str) -> String {
    json!({"error": {"message": msg, "type": err_type(code), "code": code}}).to_string()
}

fn is_fallback_code(code: &str) -> bool {
    matches!(
        code,
        "backend_unavailable"
            | "invalid_api_key"
            | "spawn_failed"
            | "write_failed"
            | "rate_limit_exceeded"
            | "unavailable"
            | "upstream_error"
    )
}

fn attach_diag_headers(
    resp: &mut Response,
    request_id: &str,
    backend: Backend,
    resolved_model: &str,
    fallback_from: Option<&str>,
) {
    let headers = resp.headers_mut();
    if let Ok(v) = axum::http::HeaderValue::from_str(request_id) {
        headers.insert("x-llmpipe-request-id", v);
    }
    headers.insert(
        "x-llmpipe-backend",
        axum::http::HeaderValue::from_static(backend.spec().id),
    );
    if let Ok(v) = axum::http::HeaderValue::from_str(resolved_model) {
        headers.insert("x-llmpipe-model", v);
    }
    if let Some(from) = fallback_from {
        if let Ok(v) = axum::http::HeaderValue::from_str(from) {
            headers.insert("x-llmpipe-fallback-from", v);
        }
    }
}

pub async fn chat(
    St(state): St<Arc<State>>,
    // Rejected here rather than by the extractor: axum's own rejection is plain
    // text, and a client parsing every failure as an OpenAI error chokes on it
    // at the first malformed body.
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let body = match body {
        Ok(b) => b,
        Err(e) => return err(StatusCode::BAD_REQUEST, &e.body_text(), "invalid_request"),
    };
    let Some(messages) = body.get("messages").and_then(Value::as_array).filter(|m| !m.is_empty())
    else {
        return err(StatusCode::BAD_REQUEST, "messages required", "missing_messages");
    };
    let tools = body.get("tools").and_then(Value::as_array).cloned().unwrap_or_default();
    let tools = match apply_tool_choice(&body, tools) {
        Ok(t) => t,
        Err(m) => return err(StatusCode::BAD_REQUEST, &m, "invalid_tool_choice"),
    };
    // OpenAI nests the name under `function`, but clients also send it flat, and
    // a name we fail to recognize here silently turns that tool's calls into
    // plain text — the tool loop then just stops, with no error anywhere.
    let declared: Vec<String> = tools.iter().filter_map(tool_name).collect();
    let requested_model = resolve_model(body.get("model").and_then(Value::as_str), default_model());
    let streaming = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    let include_usage = wants_stream_usage(&body);
    let request_id = response_id();

    let routing = state.routing.snapshot().await;
    let candidates = routing.candidates(requested_model);
    let primary_target = candidates[0].clone();
    let request_started = std::time::Instant::now();
    let mut last_fallback_resp: Option<Response> = None;

    for (idx, candidate) in candidates.iter().enumerate() {
        let has_more = idx + 1 < candidates.len();
        let fallback_from = (idx > 0).then_some(primary_target.as_str());

        let (backend, model) = match providers::route(candidate) {
            Ok((Backend::Claude, _)) if !state.claude_enabled => {
                if has_more {
                    continue;
                }
                if let Some(prev) = last_fallback_resp {
                    return prev;
                }
                let mut resp = err(StatusCode::NOT_IMPLEMENTED, "claude is disabled", "backend_unavailable");
                attach_diag_headers(&mut resp, &request_id, Backend::Claude, candidate, fallback_from);
                return resp;
            }
            Ok((Backend::Claude, m)) => (Backend::Claude, map_model(m)),
            Ok((Backend::Codex, _)) if state.codex.is_none() => {
                if has_more {
                    continue;
                }
                if let Some(prev) = last_fallback_resp {
                    return prev;
                }
                let mut resp = err(StatusCode::NOT_IMPLEMENTED, "codex is not installed", "backend_unavailable");
                attach_diag_headers(&mut resp, &request_id, Backend::Codex, candidate, fallback_from);
                return resp;
            }
            Ok((Backend::Codex, m)) => (Backend::Codex, m),
            Ok((Backend::Agy, _)) if state.agy.is_none() => {
                if has_more {
                    continue;
                }
                if let Some(prev) = last_fallback_resp {
                    return prev;
                }
                let mut resp = err(StatusCode::NOT_IMPLEMENTED, "agy is not installed", "backend_unavailable");
                attach_diag_headers(&mut resp, &request_id, Backend::Agy, candidate, fallback_from);
                return resp;
            }
            Ok((Backend::Agy, m)) => (Backend::Agy, m),
            Err(m) => {
                if let Some(prev) = last_fallback_resp {
                    return prev;
                }
                return err(StatusCode::BAD_REQUEST, &m, "model_not_found");
            }
        };

        let effort = match parse_reasoning_effort(&body, backend) {
            Ok(e) => e,
            Err(m) if idx == 0 => {
                let mut resp = err(StatusCode::BAD_REQUEST, &m, "invalid_reasoning_effort");
                attach_diag_headers(&mut resp, &request_id, backend, candidate, None);
                return resp;
            }
            Err(_) => None,
        };

        let prepared = match multimodal::prepare(messages, backend).await {
            Ok(p) => p,
            Err((m, code)) => {
                if idx > 0 && code == "unsupported_modality" {
                    if has_more {
                        continue;
                    }
                    if let Some(prev) = last_fallback_resp {
                        return prev;
                    }
                }
                log_request(&request_id, candidate, streaming, StatusCode::BAD_REQUEST.as_u16(), request_started.elapsed(), None, Some(code));
                let mut resp = err(StatusCode::BAD_REQUEST, &m, code);
                attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                return resp;
            }
        };

        let remaining = state.timeout.saturating_sub(request_started.elapsed());
        let permit = match tokio::time::timeout(
            remaining,
            state.slots.for_backend(backend).acquire_owned(),
        )
        .await
        {
            Ok(Ok(permit)) => permit,
            Ok(Err(_)) => {
                let mut resp = err(StatusCode::SERVICE_UNAVAILABLE, "shutting down", "unavailable");
                attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                if has_more {
                    last_fallback_resp = Some(resp);
                    continue;
                }
                return resp;
            }
            Err(_) => {
                let m = format!("timed out after {}s", state.timeout.as_secs());
                log_request(&request_id, candidate, streaming, StatusCode::GATEWAY_TIMEOUT.as_u16(), request_started.elapsed(), None, Some("timeout"));
                let mut resp = err(StatusCode::GATEWAY_TIMEOUT, &m, "timeout");
                attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                return resp;
            }
        };

        let (mut child, prompt) = match backend.spawn(model, messages, &prepared, &tools, effort, &state) {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::InvalidInput => {
                let msg = e.to_string();
                let code = invalid_input_code(&msg);
                log_request(&request_id, candidate, streaming, StatusCode::BAD_REQUEST.as_u16(), request_started.elapsed(), None, Some(code));
                if idx > 0 {
                    if has_more {
                        drop(permit);
                        continue;
                    }
                    if let Some(prev) = last_fallback_resp {
                        return prev;
                    }
                }
                let mut resp = err(StatusCode::BAD_REQUEST, &msg, code);
                attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                return resp;
            }
            Err(e) => {
                log_request(&request_id, candidate, streaming, StatusCode::BAD_GATEWAY.as_u16(), request_started.elapsed(), None, Some("spawn_failed"));
                let mut resp = err(StatusCode::BAD_GATEWAY, &format!("spawn failed: {e}"), "spawn_failed");
                attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                if has_more {
                    last_fallback_resp = Some(resp);
                    drop(permit);
                    continue;
                }
                return resp;
            }
        };
        let remaining = state.timeout.saturating_sub(request_started.elapsed());
        match tokio::time::timeout(remaining, providers::feed(&mut child.child, &prompt)).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                log_request(&request_id, candidate, streaming, StatusCode::BAD_GATEWAY.as_u16(), request_started.elapsed(), None, Some("write_failed"));
                let mut resp = err(StatusCode::BAD_GATEWAY, &format!("write failed: {e}"), "write_failed");
                attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                if has_more {
                    last_fallback_resp = Some(resp);
                    drop(child);
                    drop(permit);
                    continue;
                }
                return resp;
            }
            Err(_) => {
                let m = format!("timed out after {}s", state.timeout.as_secs());
                log_request(&request_id, candidate, streaming, StatusCode::GATEWAY_TIMEOUT.as_u16(), request_started.elapsed(), None, Some("timeout"));
                let mut resp = err(StatusCode::GATEWAY_TIMEOUT, &m, "timeout");
                attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                return resp;
            }
        }

        // Take the pipes here, eagerly: the SSE generator body does not run until
        // the first poll, and anything left owned by it can be dropped first.
        let out = child.child.stdout.take().expect("piped");
        let mut reader = Reader {
            lines: BufReader::new(out).lines(),
            backend,
            queue: Default::default(),
            started: request_started,
            deadline: state.timeout,
        };
        let errs = drain(child.child.stderr.take(), streaming);
        let response_model = requested_model.to_string();

        if !streaming {
            let (mut resp, err_code) = collect(
                child,
                reader,
                errs,
                permit,
                declared.clone(),
                request_id.clone(),
                response_model,
                candidate.to_string(),
                state.clone(),
            )
            .await;
            attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
            if let Some(code) = err_code {
                if has_more && is_fallback_code(code) {
                    last_fallback_resp = Some(resp);
                    continue;
                }
            }
            return resp;
        }

        if !has_more {
            let mut resp = Sse::new(stream(
                child,
                reader,
                errs,
                permit,
                declared,
                request_id.clone(),
                response_model,
                candidate.to_string(),
                include_usage,
                None,
                None,
                state,
            ))
            .into_response();
            attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
            return resp;
        }

        // Streaming with fallback available: peek until the first content or
        // terminal event so retryable startup/rate-limit errors can transparently
        // switch to the next candidate before committing SSE headers. Cap the
        // pre-SSE peek at 15s so high-effort reasoning models commit and stream
        // immediately rather than triggering client TTFB timeouts.
        let mut errs = Some(errs);
        let mut prefetched_out: Option<Out> = None;
        let mut prefetched_usage: Option<Value> = None;
        let mut prefetched_quota: Option<String> = None;
        let mut fallback_retry: Option<Response> = None;
        let mut terminal_err: Option<Response> = None;

        let _ = tokio::time::timeout(std::time::Duration::from_secs(15), async {
            loop {
                match reader.next(&mut child).await {
                    Step::Out(Out::Quota(q)) => {
                        record_claude_quota(&state, &q);
                        prefetched_quota = Some(q);
                    }
                    Step::Out(Out::Usage(u)) => {
                        prefetched_usage = Some(u);
                    }
                    Step::Out(o @ (Out::Text(_) | Out::Done)) => {
                        prefetched_out = Some(o);
                        break;
                    }
                    Step::Out(Out::Failed(m)) => {
                        let code = classify(&m);
                        let status = status_for_code(code);
                        log_request(&request_id, candidate, true, status.as_u16(), reader.started.elapsed(), extract_usage(prefetched_usage.as_ref()), Some(code));
                        let mut resp = with_quota(err(status, &m, code), prefetched_quota);
                        attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                        if is_fallback_code(code) {
                            fallback_retry = Some(resp);
                        } else {
                            terminal_err = Some(resp);
                        }
                        break;
                    }
                    Step::Out(Out::Refused(kind)) => {
                        child.kill();
                        log_request(&request_id, candidate, true, StatusCode::BAD_GATEWAY.as_u16(), reader.started.elapsed(), extract_usage(prefetched_usage.as_ref()), Some("agent_action_refused"));
                        let mut resp = with_quota(err(StatusCode::BAD_GATEWAY, &refusal(&kind), "agent_action_refused"), prefetched_quota);
                        attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                        terminal_err = Some(resp);
                        break;
                    }
                    Step::TimedOut => {
                        let m = format!("timed out after {}s", reader.deadline.as_secs());
                        log_request(&request_id, candidate, true, StatusCode::GATEWAY_TIMEOUT.as_u16(), reader.started.elapsed(), extract_usage(prefetched_usage.as_ref()), Some("timeout"));
                        let mut resp = with_quota(err(StatusCode::GATEWAY_TIMEOUT, &m, "timeout"), prefetched_quota);
                        attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                        terminal_err = Some(resp);
                        break;
                    }
                    Step::Eof => {
                        let m = last_words(errs.take().expect("errs available")).await;
                        let code = classify(&m);
                        let status = status_for_code(code);
                        log_request(&request_id, candidate, true, status.as_u16(), reader.started.elapsed(), extract_usage(prefetched_usage.as_ref()), Some(code));
                        let mut resp = with_quota(err(status, &m, code), prefetched_quota);
                        attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
                        if is_fallback_code(code) {
                            fallback_retry = Some(resp);
                        } else {
                            terminal_err = Some(resp);
                        }
                        break;
                    }
                }
            }
        })
        .await;

        if let Some(resp) = fallback_retry {
            last_fallback_resp = Some(resp);
            drop(child);
            drop(permit);
            continue;
        }
        if let Some(resp) = terminal_err {
            return resp;
        }

        let mut resp = Sse::new(stream(
            child,
            reader,
            errs.take().expect("errs available"),
            permit,
            declared,
            request_id.clone(),
            response_model,
            candidate.to_string(),
            include_usage,
            prefetched_out,
            prefetched_usage,
            state,
        ))
        .into_response();
        attach_diag_headers(&mut resp, &request_id, backend, candidate, fallback_from);
        return resp;
    }

    last_fallback_resp.unwrap_or_else(|| {
        err(StatusCode::BAD_GATEWAY, "no routing candidates available", "upstream_error")
    })
}

fn wants_stream_usage(body: &Value) -> bool {
    body.pointer("/stream_options/include_usage")
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

fn invalid_input_code(msg: &str) -> &'static str {
    let m = msg.to_ascii_lowercase();
    if m.contains("context length")
        || m.contains("context window")
        || m.contains("too long")
        || (m.contains("prompt") && (m.contains("exceeds") || m.contains("limit")))
    {
        "context_length_exceeded"
    } else {
        "invalid_request"
    }
}

fn status_for_code(code: &str) -> StatusCode {
    match code {
        "rate_limit_exceeded" => StatusCode::TOO_MANY_REQUESTS,
        "invalid_api_key" => StatusCode::UNAUTHORIZED,
        _ => StatusCode::BAD_GATEWAY,
    }
}

fn resolve_model<'a>(requested: Option<&'a str>, default: &'a str) -> &'a str {
    requested.filter(|s| !s.is_empty()).unwrap_or(default)
}

/// Enforce OpenAI `tool_choice`:
/// - absent / null / `"auto"`: pass `tools` through unchanged
/// - `"none"`: strip all tools so the model cannot emit `tool_calls`
/// - `"required"`: keep `tools` unchanged
/// - `{"type": "function", "function": {"name": "..."}}`: filter to that tool
fn apply_tool_choice(body: &Value, tools: Vec<Value>) -> Result<Vec<Value>, String> {
    let Some(tc) = body.get("tool_choice").filter(|v| !v.is_null()) else {
        return Ok(tools);
    };
    match tc {
        Value::String(s) => match s.as_str() {
            "auto" | "required" => Ok(tools),
            "none" => Ok(Vec::new()),
            other => Err(format!("invalid tool_choice `{other}`; expected none, auto, required, or a function object")),
        },
        Value::Object(obj) => {
            if obj.get("type").and_then(Value::as_str) != Some("function") {
                return Err("invalid tool_choice object: expected type `function`".into());
            }
            let Some(name) = tc
                .pointer("/function/name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return Err("invalid tool_choice object: missing function.name".into());
            };
            let filtered: Vec<Value> = tools
                .into_iter()
                .filter(|t| tool_name(t).as_deref() == Some(name))
                .collect();
            if filtered.is_empty() {
                return Err(format!("tool_choice `{name}` is not in tools"));
            }
            Ok(filtered)
        }
        _ => Err("tool_choice must be a string or function object".into()),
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
    let allowed = backend.spec().reasoning_efforts;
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
fn chunk(id: &str, model: &str, delta: Value, finish: Option<&str>) -> String {
    json!({
        "id": id,
        "object": "chat.completion.chunk",
        "created": now(),
        "model": model,
        "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
    })
    .to_string()
}

fn build_assistant_message(content: &str, tool_calls: &[Value]) -> Option<Value> {
    if content.is_empty() && tool_calls.is_empty() {
        return None;
    }
    let mut msg = json!({
        "role": "assistant",
        "content": if content.is_empty() { Value::Null } else { json!(content) },
    });
    if !tool_calls.is_empty() {
        msg["tool_calls"] = json!(tool_calls);
    }
    Some(msg)
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn utc_hms() -> String {
    let secs = now() % 86_400;
    let h = secs / 3600;
    let m = (secs % 3600) / 60;
    let s = secs % 60;
    format!("{h:02}:{m:02}:{s:02}Z")
}

fn extract_usage(u: Option<&Value>) -> Option<(u64, u64)> {
    let u = u?;
    Some((
        u.get("prompt_tokens").and_then(Value::as_u64)?,
        u.get("completion_tokens").and_then(Value::as_u64)?,
    ))
}

static REQUEST_COUNT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Emit one compact metadata-only line per `/v1/chat/completions` request
/// (never prompts, responses, or tokens) and periodically check log rotation.
fn log_request(
    request_id: &str,
    model: &str,
    streaming: bool,
    status: u16,
    elapsed: std::time::Duration,
    usage: Option<(u64, u64)>,
    err_code: Option<&str>,
) {
    let mut line = format!(
        "[{}] id={} {} stream={} status={} ms={}",
        utc_hms(),
        request_id,
        model,
        streaming,
        status,
        elapsed.as_millis()
    );
    if let Some((prompt, completion)) = usage {
        line.push_str(&format!(" in={prompt} out={completion}"));
    }
    if let Some(code) = err_code {
        line.push_str(&format!(" err={code}"));
    }
    println!("{line}");

    let n = REQUEST_COUNT.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    if n.is_multiple_of(64) {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn_blocking(|| {
                let path = crate::service::log_path();
                crate::service::rotate_log_if_needed(
                    std::path::Path::new(&path),
                    crate::service::MAX_LOG_BYTES,
                );
            });
        }
    }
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
    async fn next(&mut self, child: &mut Proc) -> Step {
        loop {
            if let Some(o) = self.queue.pop_front() {
                return Step::Out(o);
            }
            let left = self.deadline.saturating_sub(self.started.elapsed());
            let Ok(read) = tokio::time::timeout(left, self.lines.next_line()).await else {
                return Step::TimedOut;
            };
            let Ok(Some(line)) = read else { return Step::Eof };
            if line.trim().is_empty() {
                continue;
            }
            let v = match serde_json::from_str::<Value>(&line) {
                Ok(v) => v,
                Err(_) if self.backend.spec().strict_json_stdout => {
                    return Step::Out(Out::Refused("malformed JSON from CLI".into()));
                }
                Err(_) => continue,
            };
            child.observe(self.backend, &v);
            self.queue.extend(self.backend.parse(&v));
        }
    }
}

/// Cap buffered stderr per request so a chatty CLI cannot exhaust memory while
/// still keeping the tail lines needed for `last_words`.
const MAX_STDERR_BYTES: usize = 64 * 1024;

/// Kept, not just echoed: if the CLI dies without answering, its last stderr
/// line is the only explanation the client can be given. Draining also keeps
/// the child from blocking on a full pipe.
fn drain(stderr: Option<ChildStderr>, echo: bool) -> tokio::task::JoinHandle<String> {
    tokio::spawn(async move {
        let mut ring: std::collections::VecDeque<String> = std::collections::VecDeque::new();
        let mut total = 0usize;
        if let Some(e) = stderr {
            let mut l = BufReader::new(e).lines();
            while let Ok(Some(mut x)) = l.next_line().await {
                if echo {
                    eprintln!("[cli-stderr] {x}");
                }
                if x.len() > MAX_STDERR_BYTES {
                    let mut end = MAX_STDERR_BYTES;
                    while !x.is_char_boundary(end) {
                        end -= 1;
                    }
                    x.truncate(end);
                }
                let entry_len = x.len() + 1;
                while total + entry_len > MAX_STDERR_BYTES {
                    if let Some(old) = ring.pop_front() {
                        total = total.saturating_sub(old.len() + 1);
                    } else {
                        break;
                    }
                }
                total += entry_len;
                ring.push_back(x);
            }
        }
        ring.into_iter().collect::<Vec<_>>().join("\n")
    })
}

/// The last non-empty stderr line of a CLI that ended without a terminal event.
/// Bounded with a short timeout so a grandchild holding stderr open cannot
/// wedge a concurrency slot.
async fn last_words(errs: tokio::task::JoinHandle<String>) -> String {
    let e = tokio::time::timeout(std::time::Duration::from_secs(2), errs)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    e.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("cli produced no result").to_string()
}

fn refusal(kind: &str) -> String {
    format!("the CLI tried to act (`{kind}` item); llmpipe serves it as a model only, so the request was stopped")
}

#[allow(clippy::too_many_arguments)]
fn stream(
    mut child: Proc,
    mut rd: Reader,
    errs: tokio::task::JoinHandle<String>,
    permit: tokio::sync::OwnedSemaphorePermit,
    declared: Vec<String>,
    id: String,
    model: String,
    log_model: String,
    include_usage: bool,
    mut prefetched: Option<Out>,
    prefetched_usage: Option<Value>,
    state: Arc<State>,
) -> impl Stream<Item = Result<Event, std::convert::Infallible>> {
    async_stream::stream! {
        // `child` is held so its group is killed when the client disconnects mid-stream.
        let _permit = permit;
        let mut sent = sentinel::Sentinel::default();
        let mut calls = 0usize;
        let mut delivered_content = String::new();
        let mut delivered_tool_calls: Vec<Value> = Vec::new();
        let mut ended = false;
        let mut fail_code: Option<&'static str> = None;
        let mut last_usage: Option<(u64, u64)> = extract_usage(prefetched_usage.as_ref());
        let mut pending_usage: Option<Value> = prefetched_usage;
        let mut refused = None;
        let mut timed_out = false;
        // OpenAI's first chunk announces the role; clients that build the
        // message incrementally expect it before any content.
        yield Ok(Event::default().data(chunk(&id, &model, json!({"role": "assistant", "content": ""}), None)));

        loop {
            let o = if let Some(first) = prefetched.take() {
                first
            } else {
                match rd.next(&mut child).await {
                    Step::Out(o) => o,
                    Step::TimedOut => { timed_out = true; break }
                    Step::Eof => break,
                }
            };
            match o {
                Out::Text(text) => {
                    for ev in sent.push(&text) {
                        match ev {
                            sentinel::Event::Text(t) => {
                                delivered_content.push_str(&t);
                                yield Ok(Event::default().data(chunk(&id, &model, json!({"content": t}), None)));
                            }
                            sentinel::Event::Call(body) => {
                                // A malformed body is returned as text, never as a
                                // fabricated call.
                                match to_tool_call(calls, &body, &declared) {
                                    Some(tc) => {
                                        calls += 1;
                                        delivered_tool_calls.push(tc.clone());
                                        yield Ok(Event::default().data(chunk(&id, &model, json!({"tool_calls": [tc]}), None)));
                                    }
                                    None => {
                                        delivered_content.push_str(&body);
                                        yield Ok(Event::default().data(chunk(&id, &model, json!({"content": body}), None)));
                                    }
                                }
                            }
                        }
                    }
                }
                // Record for GET /status and the desktop app without injecting a
                // non-standard SSE event that breaks strict OpenAI SDK validators
                // (e.g. Vercel AI SDK / ChatWise).
                Out::Quota(q) => {
                    record_claude_quota(&state, &q);
                }
                // Buffer usage until after the final finish_reason chunk (emitted
                // only when `stream_options.include_usage` is true, per OpenAI spec).
                Out::Usage(u) => {
                    if let Some(pair) = extract_usage(Some(&u)) {
                        last_usage = Some(pair);
                    }
                    pending_usage = Some(u);
                }
                // A terminal event ends the read: a command the CLI backgrounded
                // can hold stdout open long after the turn is over.
                Out::Done => {
                    ended = true;
                    break;
                }
                Out::Failed(m) => {
                    ended = true;
                    let code = classify(&m);
                    fail_code = Some(code);
                    yield Ok(Event::default().data(sse_err(&m, code)));
                    break;
                }
                Out::Refused(kind) => {
                    child.kill();
                    refused = Some(kind);
                    break;
                }
            }
        }
        // Only clean completions flush remaining text, commit the session, and
        // emit a finish_reason chunk; error paths emit their error and [DONE].
        if let Some(kind) = refused {
            log_request(&id, &log_model, true, StatusCode::BAD_GATEWAY.as_u16(), rd.started.elapsed(), last_usage, Some("agent_action_refused"));
            yield Ok(Event::default().data(sse_err(&refusal(&kind), "agent_action_refused")));
        } else if timed_out {
            log_request(&id, &log_model, true, StatusCode::GATEWAY_TIMEOUT.as_u16(), rd.started.elapsed(), last_usage, Some("timeout"));
            let m = format!("timed out after {}s", rd.deadline.as_secs());
            yield Ok(Event::default().data(sse_err(&m, "timeout")));
        } else if let Some(code) = fail_code {
            let status = status_for_code(code);
            log_request(&id, &log_model, true, status.as_u16(), rd.started.elapsed(), last_usage, Some(code));
            // Error event already emitted above.
        } else if !ended {
            let m = last_words(errs).await;
            let code = classify(&m);
            let status = status_for_code(code);
            log_request(&id, &log_model, true, status.as_u16(), rd.started.elapsed(), last_usage, Some(code));
            yield Ok(Event::default().data(sse_err(&m, code)));
        } else {
            if let Some(sentinel::Event::Text(t)) = sent.finish() {
                delivered_content.push_str(&t);
                yield Ok(Event::default().data(chunk(&id, &model, json!({"content": t}), None)));
            }
            let assistant_msg = build_assistant_message(&delivered_content, &delivered_tool_calls);
            child.commit_session(assistant_msg.as_ref());
            let finish = if calls > 0 { "tool_calls" } else { "stop" };
            log_request(&id, &log_model, true, StatusCode::OK.as_u16(), rd.started.elapsed(), last_usage, None);
            yield Ok(Event::default().data(chunk(&id, &model, json!({}), Some(finish))));
            if include_usage {
                if let Some(u) = pending_usage {
                    yield Ok(Event::default().data(json!({
                        "id": id,
                        "object": "chat.completion.chunk",
                        "created": now(),
                        "model": model,
                        "choices": [],
                        "usage": u,
                    }).to_string()));
                }
            }
        }
        yield Ok(Event::default().data("[DONE]"));
    }
}

#[allow(clippy::too_many_arguments)]
async fn collect(
    mut child: Proc,
    mut rd: Reader,
    errs: tokio::task::JoinHandle<String>,
    permit: tokio::sync::OwnedSemaphorePermit,
    declared: Vec<String>,
    id: String,
    model: String,
    log_model: String,
    state: Arc<State>,
) -> (Response, Option<&'static str>) {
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
                ended = true;
                break;
            }
            Step::Out(Out::Failed(m)) => { ended = true; cli_err = Some(m); break }
            Step::Out(Out::Refused(kind)) => {
                child.kill();
                log_request(&id, &log_model, false, StatusCode::BAD_GATEWAY.as_u16(), rd.started.elapsed(), extract_usage(usage.as_ref()), Some("agent_action_refused"));
                return (with_quota(err(StatusCode::BAD_GATEWAY, &refusal(&kind), "agent_action_refused"), quota), Some("agent_action_refused"));
            }
            Step::TimedOut => { timed_out = true; break }
            Step::Eof => break,
        }
    }
    if let Some(m) = cli_err {
        let code = classify(&m);
        let status = status_for_code(code);
        log_request(&id, &log_model, false, status.as_u16(), rd.started.elapsed(), extract_usage(usage.as_ref()), Some(code));
        return (with_quota(err(status, &m, code), quota), Some(code));
    }
    if timed_out {
        // Say who gave up. Blaming the CLI for a deadline we set sends the
        // client looking in the wrong place.
        let m = format!("timed out after {}s", rd.deadline.as_secs());
        log_request(&id, &log_model, false, StatusCode::GATEWAY_TIMEOUT.as_u16(), rd.started.elapsed(), extract_usage(usage.as_ref()), Some("timeout"));
        return (with_quota(err(StatusCode::GATEWAY_TIMEOUT, &m, "timeout"), quota), Some("timeout"));
    }
    // No terminal event means the CLI died before answering. Both CLIs exit 0
    // in such cases, so the exit status cannot be trusted either. Returning 200
    // here would hand the client an empty assistant message and look like a
    // normal reply.
    if !ended {
        let m = last_words(errs).await;
        let code = classify(&m);
        let status = status_for_code(code);
        log_request(&id, &log_model, false, status.as_u16(), rd.started.elapsed(), extract_usage(usage.as_ref()), Some(code));
        return (with_quota(err(status, &m, code), quota), Some(code));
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

    let assistant_msg = build_assistant_message(&content, &tool_calls);
    child.commit_session(assistant_msg.as_ref());

    let mut msg = json!({"role": "assistant", "content": if content.is_empty() { Value::Null } else { json!(content) }});
    let finish = if tool_calls.is_empty() { "stop" } else {
        msg["tool_calls"] = json!(tool_calls);
        "tool_calls"
    };
    let logged_usage = extract_usage(usage.as_ref());
    let usage = usage.unwrap_or_else(|| json!({"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}));
    log_request(&id, &log_model, false, StatusCode::OK.as_u16(), rd.started.elapsed(), logged_usage, None);
    (
        with_quota(
            Json(json!({
                "id": id,
                "object": "chat.completion",
                "created": now(),
                "model": model,
                "choices": [{"index": 0, "message": msg, "finish_reason": finish}],
                "usage": usage,
            }))
            .into_response(),
            quota,
        ),
        None,
    )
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

fn has_http_429(m: &str) -> bool {
    let lower = m.to_ascii_lowercase();
    let trimmed = lower.trim();
    if trimmed == "429" {
        return true;
    }
    const PATTERNS: &[&str] = &[
        "http 429",
        "status 429",
        "status: 429",
        "status=429",
        "code 429",
        "code: 429",
        "code=429",
        "error 429",
        "error: 429",
        "429 too many",
    ];
    let bytes = lower.as_bytes();
    PATTERNS.iter().any(|pat| {
        let mut i = 0;
        while let Some(pos) = lower[i..].find(pat) {
            let end = i + pos + pat.len();
            if end == bytes.len() || !bytes[end].is_ascii_digit() {
                return true;
            }
            i += pos + 1;
        }
        false
    })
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
        || m.contains("rate_limit")
        || m.contains("quota")
        || m.contains("usage limit")
        || m.contains("usage_limit_reached")
        || m.contains("resource_exhausted")
        || m.contains("too many requests")
        || m.contains("limit reached")
        || has_http_429(&m)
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
        assert_eq!(map_model(""), "sonnet");
        assert_eq!(map_model("claude-haiku-4-5"), "haiku");
        assert_eq!(map_model("fable"), "fable");
        assert_eq!(map_model("opus[1m]"), "opus[1m]");
        assert_eq!(map_model("claude-opus-5-1"), "claude-opus-5-1");
    }

    #[test]
    fn stream_options_and_error_mappings() {
        assert!(!wants_stream_usage(&json!({})));
        assert!(!wants_stream_usage(&json!({"stream_options": {}})));
        assert!(!wants_stream_usage(&json!({"stream_options": {"include_usage": false}})));
        assert!(wants_stream_usage(&json!({"stream_options": {"include_usage": true}})));

        assert_eq!(
            invalid_input_code("rendered prompt (200001 bytes) exceeds agy CLI argument limit (200000 bytes)"),
            "context_length_exceeded"
        );
        assert_eq!(
            invalid_input_code("rendered prompt contains NUL byte, which agy CLI arguments cannot carry"),
            "invalid_request"
        );

        assert_eq!(status_for_code("invalid_api_key"), StatusCode::UNAUTHORIZED);
        assert_eq!(status_for_code("rate_limit_exceeded"), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(status_for_code("upstream_error"), StatusCode::BAD_GATEWAY);
    }

    #[test]
    fn quota_error_classified() {
        for m in [
            "You've hit your limit · resets at 5pm",
            "usage_limit_reached: please try again later",
            "quota_exceeded for model",
            "rate_limit_error from upstream",
            "HTTP 429 Too Many Requests",
            "status=429",
            "RESOURCE_EXHAUSTED: Gemini quota depleted",
            "Weekly limit reached",
            "too many requests, slow down",
        ] {
            assert_eq!(classify(m), "rate_limit_exceeded", "{m}");
        }
        assert_eq!(classify("Prompt is too long"), "context_length_exceeded");
        assert_eq!(classify("request req_14290 failed"), "upstream_error");
    }

    #[test]
    fn model_entry_has_openrouter_metadata() {
        let entry = model_entry(
            "codex/gpt-6.2-sol",
            500_000,
            Backend::Codex.spec().supported_parameters,
            &["text", "image", "file"],
        );
        assert_eq!(entry["id"], "codex/gpt-6.2-sol");
        assert_eq!(entry["object"], "model");
        assert_eq!(entry["owned_by"], "llmpipe");
        assert_eq!(entry["context_length"], 500_000);
        assert_eq!(entry["supported_parameters"], json!(["tools", "tool_choice", "stream", "reasoning_effort"]));
        assert_eq!(entry["architecture"]["input_modalities"], json!(["text", "image", "file"]));
        assert_eq!(entry["pricing"], json!({"prompt": "0", "completion": "0"}));

        let agy_entry = model_entry(
            "agy/gemini-4-neon-high",
            Backend::Agy.default_context_for("agy/gemini-4-neon-high"),
            Backend::Agy.spec().supported_parameters,
            Backend::Agy.spec().input_modalities,
        );
        assert_eq!(agy_entry["context_length"], 1_000_000);
        assert_eq!(agy_entry["architecture"]["input_modalities"], json!(["text", "file"]));
    }

    #[test]
    fn fallback_codes_exclude_non_retryable_errors() {
        for retryable in [
            "backend_unavailable",
            "invalid_api_key",
            "spawn_failed",
            "write_failed",
            "rate_limit_exceeded",
            "unavailable",
            "upstream_error",
        ] {
            assert!(is_fallback_code(retryable), "expected fallback for `{retryable}`");
        }
        for fatal in [
            "agent_action_refused",
            "context_length_exceeded",
            "invalid_request",
            "unsupported_modality",
            "timeout",
        ] {
            assert!(!is_fallback_code(fatal), "expected no fallback for `{fatal}`");
        }
    }

    #[test]
    fn diag_headers_attach_with_and_without_fallback() {
        let mut primary = StatusCode::OK.into_response();
        attach_diag_headers(&mut primary, "chatcmpl-abc", Backend::Claude, "claude-sonnet-5", None);
        assert_eq!(primary.headers().get("x-llmpipe-request-id").unwrap(), "chatcmpl-abc");
        assert_eq!(primary.headers().get("x-llmpipe-backend").unwrap(), "claude");
        assert_eq!(primary.headers().get("x-llmpipe-model").unwrap(), "claude-sonnet-5");
        assert!(primary.headers().get("x-llmpipe-fallback-from").is_none());

        let mut fallback = StatusCode::OK.into_response();
        attach_diag_headers(
            &mut fallback,
            "chatcmpl-def",
            Backend::Codex,
            "codex/gpt-6.2-sol",
            Some("claude-opus-5"),
        );
        assert_eq!(fallback.headers().get("x-llmpipe-request-id").unwrap(), "chatcmpl-def");
        assert_eq!(fallback.headers().get("x-llmpipe-backend").unwrap(), "codex");
        assert_eq!(fallback.headers().get("x-llmpipe-model").unwrap(), "codex/gpt-6.2-sol");
        assert_eq!(fallback.headers().get("x-llmpipe-fallback-from").unwrap(), "claude-opus-5");
    }

    #[test]
    fn alias_advertisement_respects_enabled_backends_and_deduplicates() {
        let mut routing = providers::routing::RoutingConfig::default();
        routing.aliases.insert("fast".into(), "claude-haiku-4-5".into());
        routing.aliases.insert("gemini-big".into(), "agy/gemini-4-neon-medium".into());
        routing.aliases.insert("codex-best".into(), "codex/gpt-6.2-sol".into());
        // Duplicate of an already-listed model ID should not be emitted twice.
        routing.aliases.insert("claude-sonnet-5".into(), "claude-opus-5".into());

        let mut data = Vec::new();
        let mut seen = std::collections::HashSet::from(["claude-sonnet-5".to_string()]);
        append_alias_models(&mut data, &mut seen, &routing, |b| b != Backend::Codex);

        let ids: Vec<&str> = data.iter().filter_map(|v| v["id"].as_str()).collect();
        assert_eq!(ids, vec!["fast", "gemini-big"]);

        assert_eq!(data[0]["context_length"], 200_000);
        assert_eq!(data[0]["architecture"]["input_modalities"], json!(["text", "image", "file"]));
        assert_eq!(data[0]["supported_parameters"], json!(["tools", "tool_choice", "stream", "reasoning_effort"]));

        assert_eq!(data[1]["context_length"], 1_000_000);
        assert_eq!(data[1]["architecture"]["input_modalities"], json!(["text", "file"]));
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
        assert_eq!(err_type("invalid_tool_choice"), "invalid_request_error");
        assert_eq!(err_type("unsupported_modality"), "invalid_request_error");
        assert_eq!(err_type("invalid_attachment"), "invalid_request_error");
        assert_eq!(err_type("agent_action_refused"), "server_error");
        assert_eq!(err_type("unavailable"), "server_error");
        let sse: Value = serde_json::from_str(&sse_err("boom", "timeout")).unwrap();
        assert_eq!(sse["error"]["type"], "server_error");
        assert_eq!(sse["error"]["code"], "timeout");
        assert_eq!(sse["error"]["message"], "boom");
    }

    #[test]
    fn has_http_429_matches_status_codes_without_false_positives() {
        for pos in [
            "429",
            "  429  ",
            "HTTP 429 Too Many Requests",
            "status 429",
            "status: 429",
            "status=429",
            "code 429",
            "code: 429",
            "code=429",
            "error 429 from upstream",
            "API Error: 429 {\"type\":\"error\"}",
            "429 Too Many Requests",
        ] {
            assert!(has_http_429(pos), "expected true for `{pos}`");
        }
        for neg in [
            "line 429: syntax error",
            "429 tokens remaining",
            "request req_14290 failed",
            "HTTP 4290 unknown",
            "status: 4291",
            "port 429 closed",
        ] {
            assert!(!has_http_429(neg), "expected false for `{neg}`");
        }
    }

    #[test]
    fn ct_eq_matches_exact_bytes() {
        assert!(ct_eq(b"", b""));
        assert!(ct_eq(b"secret-token", b"secret-token"));
        assert!(!ct_eq(b"secret-token", b"secret-tokeN"));
        assert!(!ct_eq(b"secret-token", b"secret"));
        assert!(!ct_eq(b"secret", b"secret-token"));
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

    #[test]
    fn tool_choice_filters_clears_and_validates() {
        let tools = vec![
            json!({"type": "function", "function": {"name": "a"}}),
            json!({"type": "function", "function": {"name": "b"}}),
        ];
        assert_eq!(apply_tool_choice(&json!({}), tools.clone()).unwrap().len(), 2);
        assert_eq!(apply_tool_choice(&json!({"tool_choice": null}), tools.clone()).unwrap().len(), 2);
        assert_eq!(apply_tool_choice(&json!({"tool_choice": "auto"}), tools.clone()).unwrap().len(), 2);
        assert_eq!(apply_tool_choice(&json!({"tool_choice": "required"}), tools.clone()).unwrap().len(), 2);
        assert!(apply_tool_choice(&json!({"tool_choice": "none"}), tools.clone()).unwrap().is_empty());

        let only_b = apply_tool_choice(
            &json!({"tool_choice": {"type": "function", "function": {"name": "b"}}}),
            tools.clone(),
        )
        .unwrap();
        assert_eq!(only_b.len(), 1);
        assert_eq!(tool_name(&only_b[0]).as_deref(), Some("b"));

        assert!(apply_tool_choice(
            &json!({"tool_choice": {"type": "function", "function": {"name": "missing"}}}),
            tools.clone(),
        )
        .is_err());
        assert!(apply_tool_choice(&json!({"tool_choice": "bogus"}), tools.clone()).is_err());
        assert!(apply_tool_choice(&json!({"tool_choice": 123}), tools).is_err());
    }

    #[test]
    fn default_model_routes_before_prefix_check() {
        let resolved = resolve_model(None, "codex/gpt-6.2-sol");
        assert_eq!(providers::route(resolved), Ok((Backend::Codex, "gpt-6.2-sol")));
        let empty = resolve_model(Some(""), "agy/gemini-4-carbon-low");
        assert_eq!(providers::route(empty), Ok((Backend::Agy, "gemini-4-carbon-low")));
        let explicit = resolve_model(Some("claude-sonnet-5"), "codex/gpt-6.2-sol");
        assert_eq!(providers::route(explicit), Ok((Backend::Claude, "claude-sonnet-5")));
    }

    #[test]
    fn chunk_includes_model_field() {
        let s = chunk("chatcmpl-1", "codex/gpt-6.2-sol", json!({"content": "hi"}), None);
        let v: Value = serde_json::from_str(&s).unwrap();
        assert_eq!(v["model"], "codex/gpt-6.2-sol");
        assert_eq!(v["object"], "chat.completion.chunk");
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
