mod cli;
mod openai;
mod sentinel;
mod transcript;

use axum::{routing::{get, post}, Router};
use std::sync::Arc;
use tokio::sync::Semaphore;

pub struct State {
    /// One `claude` process is ~200-400MB of node. Cap them or a parallel agent
    /// framework will OOM the machine.
    pub slots: Arc<Semaphore>,
    pub cwd: String,
    pub token: Option<String>,
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("LLMPIPE_PORT").ok().and_then(|s| s.parse().ok()).unwrap_or(42069);
    // A dedicated empty dir keeps git status and the directory tree out of the
    // model's context, and keeps session jsonl files in one bucket.
    let cwd = std::env::var("LLMPIPE_CWD")
        .unwrap_or_else(|_| format!("{}/.llmpipe/cwd", std::env::var("HOME").unwrap_or_default()));
    std::fs::create_dir_all(&cwd).expect("create work dir");

    check_cli_version();

    let max: usize = std::env::var("LLMPIPE_MAX_CONCURRENT").ok().and_then(|s| s.parse().ok()).unwrap_or(4);
    let state = Arc::new(State {
        slots: Arc::new(Semaphore::new(max)),
        cwd,
        token: std::env::var("LLMPIPE_TOKEN").ok(),
    });

    let app = Router::new()
        .route("/v1/chat/completions", post(openai::chat))
        .route("/v1/models", get(openai::models))
        .route("/healthz", get(|| async { "ok" }))
        .with_state(state);

    let addr = format!("127.0.0.1:{port}");
    println!("llmpipe on http://{addr} (max {max} concurrent)");
    let listener = tokio::net::TcpListener::bind(&addr).await.expect("bind");
    axum::serve(listener, app).await.unwrap();
}

/// The CLI is an unversioned contract: `--restricted` already behaves
/// differently from its own docs. Record what we ran against.
fn check_cli_version() {
    match std::process::Command::new("claude").arg("--version").output() {
        Ok(o) => println!("claude {}", String::from_utf8_lossy(&o.stdout).trim()),
        Err(e) => {
            eprintln!("`claude` not runnable: {e}");
            std::process::exit(1);
        }
    }
}
