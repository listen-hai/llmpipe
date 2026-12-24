mod protocol;
mod providers;
mod service;
mod session;

use axum::{routing::{get, post}, Router};
use crate::protocol::openai;
use crate::providers::{agy, claude, codex, Backend, ModelCache, Proc};
use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::Semaphore;

/// Per-backend concurrency caps so a busy or wedged backend cannot starve the others.
/// Caps come from `BackendSpec::max_concurrency_cap` (e.g. `agy` is capped at 1
/// because concurrent `agy` CLI processes deadlock on its shared store).
pub struct BackendSlots {
    slots: HashMap<Backend, (usize, Arc<Semaphore>)>,
}

impl BackendSlots {
    pub fn new(max: usize) -> Self {
        let slots = Backend::ALL
            .iter()
            .map(|&b| {
                let cap = b.spec().max_concurrency_cap.unwrap_or(max);
                (b, (cap, Arc::new(Semaphore::new(cap))))
            })
            .collect();
        Self { slots }
    }

    pub fn limit(&self, b: Backend) -> usize {
        self.slots[&b].0
    }

    pub fn for_backend(&self, b: Backend) -> Arc<Semaphore> {
        self.slots[&b].1.clone()
    }

    pub fn available(&self, b: Backend) -> usize {
        self.slots[&b].1.available_permits()
    }
}

pub struct State {
    pub port: u16,
    pub max_concurrent: usize,
    /// One `claude` process is ~200-400MB of node. Cap them or a parallel agent
    /// framework will OOM the machine.
    pub slots: BackendSlots,
    pub cwd: String,
    pub token: Option<String>,
    /// A hung CLI would otherwise hold its slot forever; four of them wedge the
    /// gateway until every client gives up.
    pub timeout: std::time::Duration,
    /// Whether the `claude` backend is enabled (`false` when `LLMPIPE_SKIP_CLAUDE=1`).
    pub claude_enabled: bool,
    /// Isolated codex environment for `codex/` models; `None` (codex not runnable) makes them 501s.
    pub codex: Option<codex::CodexEnv>,
    /// Environment for `agy/` models; `None` (agy not runnable) makes them 501s.
    pub agy: Option<agy::AgyEnv>,
    /// Unified on-disk + in-memory cache of discovered models across all backends.
    pub model_cache: ModelCache,
    /// On-disk + in-memory model aliases and fallback chains (`<LLMPIPE_HOME>/routing.json`).
    pub routing: providers::routing::RoutingStore,
    /// Latest parsed quota JSON observed from `claude` responses.
    pub claude_quota: std::sync::Mutex<Option<serde_json::Value>>,
    /// Cached `agy usage` output for `/status`, populated on demand (`POST /status/refresh`).
    pub agy_quota_cache: tokio::sync::Mutex<Option<serde_json::Value>>,
    /// Serializes on-demand `POST /status/refresh` model and quota refreshes.
    pub refresh_lock: tokio::sync::Mutex<()>,
}

fn main() {
    let cmd = std::env::args().nth(1).unwrap_or_else(|| "serve".into());
    let port = env_port();
    let r = match cmd.as_str() {
        "serve" => return serve(),
        "install" => service::install(port),
        "uninstall" => service::uninstall(),
        "start" => service::start(),
        "stop" => service::stop(),
        "restart" => service::stop().and_then(|_| service::start()),
        "status" => return service::status(port, &work_dir()),
        "clean" => service::clean(&work_dir()),
        "reset" => service::reset(),
        "-h" | "--help" | "help" => return usage(),
        other => Err(format!("unknown command: {other}")),
    };
    if let Err(e) = r {
        eprintln!("error: {e}");
        std::process::exit(1);
    }
}

fn usage() {
    println!(
        "llmpipe — OpenAI-compatible gateway over the claude, codex and agy CLIs

  serve       run in the foreground (default)
  install     register as a launchd agent and start it
  uninstall   unregister
  start       start the registered agent
  stop        stop it (survives KeepAlive)
  restart     stop then start
  status      registration, liveness, port, log path
  clean       trim the log and drop transcripts older than a day
  reset       clear all session transcripts, codex rollouts, cwd and log (keeps logins & service)

endpoints: /v1/chat/completions  /v1/models  /status  /status/refresh  /routing  /healthz

env: LLMPIPE_HOME LLMPIPE_PORT LLMPIPE_MAX_CONCURRENT LLMPIPE_TOKEN LLMPIPE_CWD
     LLMPIPE_TIMEOUT_SECS LLMPIPE_MODEL LLMPIPE_KEEP_SESSIONS_SECS
     LLMPIPE_CODEX_HOME LLMPIPE_AGY_PROJECT
     LLMPIPE_HOME sets the root data directory (default ~/.llmpipe, can point
     to an external drive such as /Volumes/SSD/llmpipe)
     CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`; the spawned CLI
     runs with its own config dir, <LLMPIPE_HOME>/claude, and no other login)
     `codex/` models run with an isolated CODEX_HOME (<LLMPIPE_HOME>/codex by
     default, override with LLMPIPE_CODEX_HOME)
     `agy/` models run under --project llmpipe (override with LLMPIPE_AGY_PROJECT)"
    );
}

/// A dedicated empty dir keeps git status and the directory tree out of the
/// model's context, and puts every session file in one bucket.
///
/// Resolved, because the CLI names its transcript directory after the *resolved*
/// cwd: an unresolved path (a symlink, a trailing slash, /tmp vs /private/tmp)
/// makes every session lookup miss silently and replay in full forever. Every
/// subcommand derives it the same way, or `clean` would sweep a directory the
/// daemon is not using.
fn work_dir() -> String {
    let cwd = std::env::var("LLMPIPE_CWD")
        .ok()
        .filter(|v| !v.is_empty())
        .or_else(|| service::unit_env("LLMPIPE_CWD"))
        .unwrap_or_else(|| format!("{}/cwd", service::effective_data_dir()));
    std::fs::create_dir_all(&cwd).expect("create work dir");
    std::fs::canonicalize(&cwd).map(|p| p.to_string_lossy().into_owned()).unwrap_or(cwd)
}

fn env_port() -> u16 {
    std::env::var("LLMPIPE_PORT").ok().and_then(|s| s.parse().ok()).unwrap_or(42069)
}

#[tokio::main]
async fn serve() {
    service::rotate_log_if_needed(
        std::path::Path::new(&service::log_path()),
        service::MAX_LOG_BYTES,
    );

    let port = env_port();
    let cwd = work_dir();

    let data_root = std::path::PathBuf::from(service::effective_data_dir());
    let model_cache = ModelCache::load(data_root.join("models-cache.json"));
    let routing = providers::routing::RoutingStore::load(data_root.join("routing.json"));

    let claude_enabled = !service::skip_claude();
    if claude_enabled {
        check_cli_version().await;
    } else {
        println!("claude backend disabled ({}=1)", service::SKIP_CLAUDE);
    }
    // Optional: without codex or agy the gateway still serves claude.
    let codex = codex::probe(&model_cache).await;
    if let Some(ref c) = codex {
        println!("codex home: {}", c.home);
    }
    let agy = agy::probe(&model_cache).await;
    if let Some(ref a) = agy {
        println!("agy project: {}", a.project);
    }
    if claude_enabled {
        println!("claude config dir: {}", session::config_dir());
    }
    println!("auth: {}", service::auth_status(false));

    // One request leaves one transcript, and they are the session index rather
    // than logs, so they cannot simply be turned off. Sweeping the cold ones at
    // startup bounds the directory without touching anything still resumable —
    // past the cache TTL a transcript can no longer earn a hit anyway.
    let keep = std::time::Duration::from_secs(
        std::env::var("LLMPIPE_KEEP_SESSIONS_SECS").ok().and_then(|s| s.parse().ok()).unwrap_or(24 * 3600),
    );
    let swept = session::sweep(&cwd, keep);
    if swept > 0 {
        println!("swept {swept} cold transcripts");
    }
    if let Some(ref c) = codex {
        let user_home = std::env::var("HOME").unwrap_or_default();
        if !user_home.is_empty() && service::is_managed_llmpipe_dir(&c.home, &user_home) {
            let codex_swept = session::sweep_dir(std::path::Path::new(&c.home).join("sessions").as_path(), keep);
            if codex_swept > 0 {
                println!("swept {codex_swept} cold codex sessions");
            }
        }
    }

    let max: usize = std::env::var("LLMPIPE_MAX_CONCURRENT").ok().and_then(|s| s.parse().ok()).filter(|n| *n > 0).unwrap_or(4);
    let state = Arc::new(State {
        port,
        max_concurrent: max,
        slots: BackendSlots::new(max),
        cwd,
        token: std::env::var("LLMPIPE_TOKEN").ok().filter(|s| !s.is_empty()),
        timeout: std::time::Duration::from_secs(
            std::env::var("LLMPIPE_TIMEOUT_SECS")
                .ok()
                .and_then(|s| s.parse().ok())
                .filter(|n| *n > 0)
                .unwrap_or(600),
        ),
        claude_enabled,
        codex,
        agy,
        model_cache,
        routing,
        claude_quota: std::sync::Mutex::new(None),
        agy_quota_cache: tokio::sync::Mutex::new(None),
        refresh_lock: tokio::sync::Mutex::new(()),
    });

    let protected = Router::new()
        .route("/v1/chat/completions", post(openai::chat))
        .route("/v1/models", get(openai::models))
        .route("/status", get(openai::status))
        .route("/status/refresh", post(openai::status_refresh))
        .route("/routing", get(openai::get_routing).put(openai::put_routing))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            openai::require_auth,
        ));

    let app = Router::new()
        .merge(protected)
        .route("/healthz", get(|| async { "ok" }))
        .layer(axum::extract::DefaultBodyLimit::max(32 * 1024 * 1024))
        .layer(axum::middleware::from_fn(openai::local_only))
        .with_state(state);

    let addr = format!("127.0.0.1:{port}");
    println!("llmpipe on http://{addr} (max {max} concurrent)");
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind");
    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .unwrap();
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

/// The CLI is an unversioned contract: `--restricted` already behaves
/// differently from its own docs. Record what we ran against.
async fn check_cli_version() {
    use std::process::Stdio;
    use tokio::io::AsyncReadExt;

    let mut cmd = claude::command();
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .process_group(0)
        .kill_on_drop(true);
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("`claude` not runnable: {e}");
            std::process::exit(1);
        }
    };
    let mut proc = Proc::new(child, None);
    let mut out = proc.child.stdout.take().expect("stdout piped");
    let mut err = proc.child.stderr.take().expect("stderr piped");
    let res = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        tokio::try_join!(out.read_to_end(&mut stdout), err.read_to_end(&mut stderr))?;
        let status = proc.child.wait().await?;
        Ok::<_, std::io::Error>((status, stdout, stderr))
    })
    .await;
    match res {
        Ok(Ok((status, stdout, _stderr))) if status.success() => {
            println!("claude {}", String::from_utf8_lossy(&stdout).trim());
        }
        Ok(Ok((_, _, stderr))) => {
            eprintln!("`claude --version` failed: {}", String::from_utf8_lossy(&stderr).trim());
            std::process::exit(1);
        }
        Ok(Err(e)) => {
            proc.kill();
            eprintln!("`claude` not runnable: {e}");
            std::process::exit(1);
        }
        Err(_) => {
            proc.kill();
            eprintln!("`claude --version` timed out after 10s");
            std::process::exit(1);
        }
    }
}
