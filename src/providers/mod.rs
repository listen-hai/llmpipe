//! The seam between a CLI and the OpenAI layer. Each backend turns a request
//! into a running process and its stdout lines into `Out`, and `protocol::openai`
//! reads only `Out`, so its stream and collect loops never learn which CLI is
//! behind them.
//!
//! ## Adding a new provider
//! 1. Add a variant to `Backend`, append it to `Backend::ALL`,
//!    and add its `BackendSpec` entry in `Backend::spec()` below.
//! 2. Add `src/providers/<name>.rs` implementing `probe`, `spawn`, `parse`, and
//!    `discover_models`, and declare `pub mod <name>;` below.
//! 3. Wire it in `Backend::spawn` / `Backend::parse`, `src/main.rs`, and
//!    `src/protocol/openai.rs`.

pub mod agy;
pub mod claude;
pub mod codex;
pub mod routing;

use crate::protocol::multimodal;
use crate::State;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, RwLock};

/// Which backend serves a request, OpenRouter-style: the `model` field is
/// `<backend>/<model>`, so one endpoint fronts every subscription and a client
/// switches provider by changing a string.
///
/// A bare name (`sonnet`, `claude-opus-5`, `opus[1m]`) is claude's, as it was
/// before backends existed: every client configured against the old gateway
/// keeps working unchanged.
#[derive(Debug, PartialEq, Eq, Hash, Clone, Copy)]
pub enum Backend {
    Claude,
    Codex,
    Agy,
}

/// Split a requested model into the backend that serves it and the model name
/// that backend's CLI receives.
///
/// An OpenRouter name like `anthropic/claude-opus-5` is refused rather than
/// aliased: which subscription a request spends should be readable from the
/// model string alone. The returned name is passed on as-is: the claude path
/// still runs it through its alias table, and an empty name still means that
/// backend's default. `Err` carries a message for the client — it becomes a 400
/// naming the problem, never a silent fallback to some other backend.
pub fn route(requested: &str) -> Result<(Backend, &str), String> {
    let Some((prefix, model)) = requested.split_once('/') else {
        return Ok((Backend::Claude, requested));
    };
    Backend::ALL
        .iter()
        .copied()
        .find(|b| b.spec().id == prefix)
        .map(|b| (b, model))
        .ok_or_else(|| {
            let known: Vec<_> = Backend::ALL.iter().map(|b| format!("{}/", b.spec().id)).collect();
            format!("unknown backend `{prefix}/` in model `{requested}`; use one of {}", known.join(", "))
        })
}

/// Discovered model metadata advertised by `/v1/models`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ModelInfo {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u64>,
}

/// Static capability table for a CLI backend. Keeps provider-specific limits,
/// modalities, and defaults in one place instead of scattered `match` arms.
pub struct BackendSpec {
    pub id: &'static str,
    pub default_context: u64,
    pub supported_parameters: &'static [&'static str],
    pub input_modalities: &'static [&'static str],
    pub supports_native_pdf: bool,
    pub reasoning_efforts: &'static [&'static str],
    pub max_concurrency_cap: Option<usize>,
    pub strict_json_stdout: bool,
    pub default_models: &'static [&'static str],
}

impl BackendSpec {
    pub fn supports_images(&self) -> bool {
        self.input_modalities.contains(&"image")
    }
}

const CLAUDE_SPEC: BackendSpec = BackendSpec {
    id: "claude",
    default_context: 200_000,
    supported_parameters: &["tools", "tool_choice", "stream", "reasoning_effort"],
    input_modalities: &["text", "image", "file"],
    supports_native_pdf: true,
    reasoning_efforts: &["low", "medium", "high", "xhigh", "max"],
    max_concurrency_cap: None,
    strict_json_stdout: false,
    default_models: &[
        "claude-fable-5",
        "claude-opus-5",
        "claude-sonnet-5",
        "claude-haiku-4-5",
    ],
};

const CODEX_SPEC: BackendSpec = BackendSpec {
    id: "codex",
    default_context: 272_000,
    supported_parameters: &["tools", "tool_choice", "stream", "reasoning_effort"],
    input_modalities: &["text", "image", "file"],
    supports_native_pdf: false,
    reasoning_efforts: &["none", "minimal", "low", "medium", "high", "xhigh", "max"],
    max_concurrency_cap: None,
    strict_json_stdout: true,
    default_models: &[
        "codex/gpt-6.2-sol",
        "codex/gpt-6-astra",
        "codex/gpt-5.6-luna",
    ],
};

const AGY_SPEC: BackendSpec = BackendSpec {
    id: "agy",
    default_context: 1_000_000,
    supported_parameters: &["tools", "tool_choice", "stream", "reasoning_effort"],
    input_modalities: &["text", "file"],
    supports_native_pdf: false,
    reasoning_efforts: &["none", "low", "medium", "high", "xhigh", "max"],
    max_concurrency_cap: Some(1),
    strict_json_stdout: true,
    default_models: &[
        "agy/gemini-4-carbon-low",
        "agy/gemini-4-carbon-medium",
        "agy/gemini-4-neon-medium",
        "agy/gemini-4-hydrogen-low",
    ],
};

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct CachedBackend {
    #[serde(default)]
    cli_version: String,
    models: Vec<ModelInfo>,
}

/// On-disk + in-memory cache of discovered models keyed by `BackendSpec::id`.
/// Refreshed on first run (when empty), when the backing CLI version changes,
/// or on explicit `POST /status/refresh` requests — never during idle polling.
pub struct ModelCache {
    path: PathBuf,
    entries: RwLock<BTreeMap<String, CachedBackend>>,
    persist_lock: Mutex<()>,
}

impl ModelCache {
    /// Load cached models from `path`. Missing, corrupt, or legacy-format files start empty.
    pub fn load(path: PathBuf) -> Self {
        let entries = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<BTreeMap<String, CachedBackend>>(&s).ok())
            .unwrap_or_default();
        Self {
            path,
            entries: RwLock::new(entries),
            persist_lock: Mutex::new(()),
        }
    }

    pub async fn get(&self, backend: Backend) -> Vec<ModelInfo> {
        self.entries
            .read()
            .await
            .get(backend.spec().id)
            .map(|e| e.models.clone())
            .unwrap_or_default()
    }

    pub async fn is_empty_for(&self, backend: Backend) -> bool {
        self.entries
            .read()
            .await
            .get(backend.spec().id)
            .is_none_or(|e| e.models.is_empty())
    }

    /// Returns `true` only when cached models are non-empty and match the
    /// non-empty `cli_version`.
    pub async fn is_fresh(&self, backend: Backend, cli_version: &str) -> bool {
        if cli_version.is_empty() {
            return false;
        }
        self.entries
            .read()
            .await
            .get(backend.spec().id)
            .is_some_and(|e| !e.models.is_empty() && e.cli_version == cli_version)
    }

    /// Update the cache for `backend` and persist atomically on a blocking
    /// thread. Ignores empty lists so a transient CLI discovery failure never
    /// clobbers good data.
    pub async fn set(&self, backend: Backend, cli_version: String, models: Vec<ModelInfo>) {
        if models.is_empty() {
            return;
        }
        {
            let mut map = self.entries.write().await;
            map.insert(
                backend.spec().id.to_string(),
                CachedBackend { cli_version, models },
            );
        }
        let _persist_guard = self.persist_lock.lock().await;
        let snapshot = {
            let map = self.entries.read().await;
            serde_json::to_string_pretty(&*map)
        };
        let Ok(json) = snapshot else {
            return;
        };
        let path = self.path.clone();
        match tokio::task::spawn_blocking(move || write_atomic_file(&path, json.as_bytes())).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => eprintln!("warning: failed to persist model cache: {e}"),
            Err(e) => eprintln!("warning: failed to persist model cache: {e}"),
        }
    }
}

/// Atomically write `bytes` to `path` with `0600` permissions via a unique
/// sibling temp file + `sync_all` + `rename`.
pub(crate) fn write_atomic_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut tmp_name = path.as_os_str().to_os_string();
    tmp_name.push(format!(
        ".tmp.{}.{}",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let tmp_path = PathBuf::from(tmp_name);

    let write_res = (|| -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp_path)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp_path, path)
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_res
}

/// Run a bounded probe command in its own process group so a hung CLI (and
/// anything it spawned) is killed on timeout or exit.
pub async fn run_probe_cmd(
    program: &str,
    envs: &[(&str, &str)],
    args: &[&str],
    timeout: Duration,
) -> std::io::Result<Output> {
    let mut cmd = Command::new(program);
    for &(k, v) in envs {
        cmd.env(k, v);
    }
    let mut proc = Proc::new(
        cmd.args(args)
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
    let res = tokio::time::timeout(timeout, async {
        let mut stdout = Vec::new();
        let mut stderr = Vec::new();
        tokio::try_join!(out.read_to_end(&mut stdout), err.read_to_end(&mut stderr))?;
        if let Some(pid) = proc.child.id() {
            // Wait briefly for the leader to become an unreaped zombie so we
            // preserve its real exit status while still owning its pgid.
            let deadline = tokio::time::Instant::now() + Duration::from_millis(200);
            while !leader_exited(pid) && tokio::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            // SAFETY: the leader has not been reaped yet, so `pid` (and its
            // pgid) cannot have been reused; an empty group returns ESRCH.
            unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
        }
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
            Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("timed out after {}s", timeout.as_secs()),
            ))
        }
    }
}

/// One thing a CLI said, in the terms the OpenAI layer needs.
#[derive(Debug, PartialEq)]
pub enum Out {
    /// Assistant text, whole or a fragment.
    Text(String),
    /// Already OpenAI-shaped: `{prompt_tokens, completion_tokens, total_tokens}`.
    Usage(Value),
    /// claude's `unifiedWindows` JSON; codex emits none.
    Quota(String),
    /// Terminal success.
    Done,
    /// Terminal failure the CLI reported.
    Failed(String),
    /// The CLI tried to act (an item type outside its allowlist). Fatal.
    Refused(String),
}

impl Backend {
    pub const ALL: &'static [Backend] = &[Backend::Claude, Backend::Codex, Backend::Agy];

    pub fn spec(self) -> &'static BackendSpec {
        match self {
            Backend::Claude => &CLAUDE_SPEC,
            Backend::Codex => &CODEX_SPEC,
            Backend::Agy => &AGY_SPEC,
        }
    }

    pub fn default_context_for(self, model_id: &str) -> u64 {
        if self == Backend::Agy && model_id.contains("claude") {
            Backend::Claude.spec().default_context
        } else {
            self.spec().default_context
        }
    }

    /// Start the CLI for this request. Returns the child and the prompt to feed
    /// it on stdin.
    pub fn spawn(
        self,
        model: &str,
        raw_messages: &[Value],
        prepared: &multimodal::Prepared,
        tools: &[Value],
        effort: Option<&str>,
        state: &State,
    ) -> std::io::Result<(Proc, String)> {
        match self {
            Backend::Claude => {
                let (child, prompt, sid_guard) = claude::spawn(model, raw_messages, prepared, tools, effort, &state.cwd)?;
                Ok((Proc::new(child, None).with_claude_sid(sid_guard), prompt))
            }
            Backend::Codex => {
                let env = state.codex.as_ref().ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::NotFound, "codex is not installed")
                })?;
                codex::spawn(model, raw_messages, prepared, tools, effort, env, &state.cwd)
            }
            Backend::Agy => {
                let env = state.agy.as_ref().ok_or_else(|| {
                    std::io::Error::new(std::io::ErrorKind::NotFound, "agy is not installed")
                })?;
                agy::spawn(model, raw_messages, prepared, tools, effort, env, &state.cwd)
            }
        }
    }

    /// Translate one stdout line. Most lines say nothing the client needs.
    pub fn parse(self, line: &Value) -> Vec<Out> {
        match self {
            Backend::Claude => claude::parse(line),
            Backend::Codex => codex::parse(line),
            Backend::Agy => agy::parse(line),
        }
    }
}

/// A running CLI, as its own process-group leader. Every exit path ends in
/// `Drop` — a finished turn, a timeout, a client that hung up mid-stream, a
/// refusal — and there its whole group is killed, whether or not the CLI itself
/// has exited, so nothing it launched outlives the request. `kill_on_drop`
/// alone reaches only the CLI itself.
pub struct Proc {
    pub child: Child,
    lease: Option<crate::session::Lease>,
    claude_sid: Option<crate::session::ClaudeSidGuard>,
    _temp_dir: Option<multimodal::TempDir>,
}

impl Proc {
    pub fn new(child: Child, lease: Option<crate::session::Lease>) -> Self {
        Self { child, lease, claude_sid: None, _temp_dir: None }
    }

    /// Hold an in-flight Claude session ID reservation until the child's process
    /// group has been torn down in `Drop`.
    pub fn with_claude_sid(mut self, guard: crate::session::ClaudeSidGuard) -> Self {
        self.claude_sid = Some(guard);
        self
    }

    /// Attach a per-request temp directory that is deleted on drop (after
    /// `Proc::drop` has killed the child's process group).
    pub fn with_temp_dir(mut self, dir: multimodal::TempDir) -> Self {
        self._temp_dir = Some(dir);
        self
    }

    /// Extract backend session metadata (e.g. codex thread id, agy conversation id) for the active lease.
    pub fn observe(&mut self, backend: Backend, v: &Value) {
        let Some(lease) = self.lease.as_mut() else {
            return;
        };
        match backend {
            Backend::Codex => {
                if v.get("type").and_then(Value::as_str) == Some("thread.started") {
                    if let Some(tid) = v.get("thread_id").and_then(Value::as_str) {
                        lease.observe(tid);
                    }
                }
            }
            Backend::Agy => {
                if v.get("event").and_then(Value::as_str) == Some("init") {
                    if let Some(cid) = v.get("conversation_id").and_then(Value::as_str) {
                        lease.observe(cid);
                    }
                }
            }
            Backend::Claude => {}
        }
    }

    /// Commit the session lease after a clean terminal completion.
    pub fn commit_session(&mut self, assistant_msg: Option<&Value>) {
        if let Some(lease) = self.lease.as_mut() {
            lease.commit(assistant_msg);
        }
        if let Some(claude_sid) = self.claude_sid.as_mut() {
            claude_sid.commit(assistant_msg);
        }
    }

    /// Kill the group now. A refused CLI may already have launched the command
    /// it announced, as a grandchild.
    ///
    /// Signalled in rounds: a process the CLI is forking at the instant of the
    /// first signal can miss it (measured on macOS: an orphaned grandchild left
    /// in the group). Until the leader is reaped its pid, and so this pgid,
    /// cannot be reused, so the later rounds cannot hit anything else. Blocks
    /// ~10ms; only refusals, timeouts and hang-ups pay it.
    pub fn kill(&mut self) {
        if let Some(pid) = self.child.id() {
            for _ in 0..5 {
                // SAFETY: killpg only sends a signal; an empty group fails with ESRCH.
                unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
        }
        let _ = self.child.start_kill();
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        // Signal before anything reaps the leader (and before `lease` drops).
        // `try_wait` here would free its pid, the only safe handle on the group,
        // and a command it backgrounded before exiting would outlive the request.
        // Nothing in llmpipe waits on the child, so `id()` stays Some until this drop.
        let Some(pid) = self.child.id() else { return };
        if leader_exited(pid) {
            // A dead leader forks nothing more, so one signal reaches what it left.
            // SAFETY: as in `kill`; the unreaped zombie keeps the pgid ours.
            unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
        } else {
            self.kill();
        }
    }
}

/// Whether `pid` has exited, without reaping it. Unknown counts as running, so
/// an error takes the full kill.
fn leader_exited(pid: u32) -> bool {
    // SAFETY: waitid writes only into `info`; WNOWAIT leaves the child unreaped.
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let r = unsafe {
        libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT)
    };
    r == 0 && info.si_pid != 0
}

/// Write the prompt, then drop stdin to close it. Without the close a CLI
/// waits for interactive input when auth has expired and the request hangs
/// forever. (`shutdown()` is a no-op on a unix pipe; dropping the handle is what
/// actually closes it.)
pub async fn feed(child: &mut Child, prompt: &str) -> std::io::Result<()> {
    let mut stdin = child.stdin.take().expect("stdin piped");
    stdin.write_all(prompt.as_bytes()).await?;
    stdin.shutdown().await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_cache_path(label: &str) -> PathBuf {
        std::env::temp_dir()
            .join(format!("llmpipe-model-cache-{label}-{}", uuid::Uuid::new_v4().simple()))
            .join("models-cache.json")
    }

    #[tokio::test]
    async fn model_cache_loads_missing_and_corrupt_as_empty() {
        let missing = temp_cache_path("missing");
        let cache = ModelCache::load(missing);
        for &b in Backend::ALL {
            assert!(cache.is_empty_for(b).await);
            assert!(cache.get(b).await.is_empty());
        }

        let corrupt = temp_cache_path("corrupt");
        std::fs::create_dir_all(corrupt.parent().unwrap()).unwrap();
        std::fs::write(&corrupt, "{not valid json").unwrap();
        let cache = ModelCache::load(corrupt.clone());
        for &b in Backend::ALL {
            assert!(cache.is_empty_for(b).await);
        }
        let _ = std::fs::remove_dir_all(corrupt.parent().unwrap());
    }

    #[tokio::test]
    async fn model_cache_atomic_roundtrip_version_freshness_and_non_empty_guard() {
        let path = temp_cache_path("roundtrip");
        let cache = ModelCache::load(path.clone());

        let codex_models = vec![
            ModelInfo { id: "codex/gpt-6.2-sol".into(), context_length: Some(500_000) },
            ModelInfo { id: "codex/gpt-6-astra".into(), context_length: None },
        ];
        let agy_models = vec![
            ModelInfo { id: "agy/gemini-4-neon-high".into(), context_length: None },
        ];

        cache.set(Backend::Codex, "codex-cli 0.179.0".into(), codex_models.clone()).await;
        cache.set(Backend::Agy, "1.2.0".into(), agy_models.clone()).await;
        assert!(!cache.is_empty_for(Backend::Codex).await);
        assert!(!cache.is_empty_for(Backend::Agy).await);
        assert!(cache.is_empty_for(Backend::Claude).await);

        assert!(cache.is_fresh(Backend::Codex, "codex-cli 0.179.0").await);
        assert!(!cache.is_fresh(Backend::Codex, "codex-cli 0.180.0").await);
        assert!(!cache.is_fresh(Backend::Codex, "").await);
        assert!(cache.is_fresh(Backend::Agy, "1.2.0").await);
        assert!(!cache.is_fresh(Backend::Agy, "1.3.0").await);
        assert!(!cache.is_fresh(Backend::Claude, "2.1.0").await);

        // Empty update must not clobber existing cached entries or version.
        cache.set(Backend::Agy, "1.3.0".into(), Vec::new()).await;
        assert_eq!(cache.get(Backend::Agy).await, agy_models);
        assert!(cache.is_fresh(Backend::Agy, "1.2.0").await);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "cache file mode should be 0600, got {mode:o}");
        }

        // Reload from disk in a fresh ModelCache instance.
        let reloaded = ModelCache::load(path.clone());
        assert_eq!(reloaded.get(Backend::Codex).await, codex_models);
        assert_eq!(reloaded.get(Backend::Agy).await, agy_models);
        assert!(reloaded.is_fresh(Backend::Codex, "codex-cli 0.179.0").await);
        assert!(!reloaded.is_fresh(Backend::Codex, "codex-cli 0.180.0").await);
        assert!(reloaded.is_fresh(Backend::Agy, "1.2.0").await);
        assert!(reloaded.is_empty_for(Backend::Claude).await);

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn backend_spec_invariants() {
        let mut ids = std::collections::HashSet::new();
        for &b in Backend::ALL {
            let spec = b.spec();
            assert!(ids.insert(spec.id), "duplicate backend id: {}", spec.id);
            assert!(spec.default_context > 0);
            assert!(!spec.supported_parameters.is_empty());
            assert!(!spec.input_modalities.is_empty());
            assert!(!spec.reasoning_efforts.is_empty());
            assert!(!spec.default_models.is_empty());
            assert_eq!(
                spec.supports_images(),
                spec.input_modalities.contains(&"image"),
                "{} supports_images() must match input_modalities",
                spec.id
            );
        }
        assert!(Backend::Claude.spec().supports_images());
        assert!(Backend::Codex.spec().supports_images());
        assert!(!Backend::Agy.spec().supports_images());
        assert_eq!(Backend::Agy.spec().max_concurrency_cap, Some(1));
        assert_eq!(Backend::Claude.spec().max_concurrency_cap, None);
        assert_eq!(Backend::Codex.spec().max_concurrency_cap, None);
        assert!(!Backend::Claude.spec().strict_json_stdout);
        assert!(Backend::Codex.spec().strict_json_stdout);
        assert!(Backend::Agy.spec().strict_json_stdout);
        assert_eq!(Backend::Agy.default_context_for("agy/gemini-4-neon-high"), 1_000_000);
        assert_eq!(Backend::Agy.default_context_for("agy/claude-opus-5-5-high"), 200_000);
        assert_eq!(Backend::Codex.default_context_for("codex/gpt-6.2-sol"), 272_000);
        assert_eq!(Backend::Claude.default_context_for("claude-opus-5"), 200_000);
    }

    /// The contract every client of the old gateway relies on.
    #[test]
    fn bare_names_stay_on_claude() {
        for m in ["", "sonnet", "claude-opus-5", "opus[1m]", "claude-haiku-4-5"] {
            assert_eq!(route(m), Ok((Backend::Claude, m)), "{m}");
        }
    }

    #[test]
    fn prefix_picks_the_backend() {
        assert_eq!(route("claude/opus"), Ok((Backend::Claude, "opus")));
        assert_eq!(route("codex/gpt-6-astra"), Ok((Backend::Codex, "gpt-6-astra")));
        assert_eq!(route("agy/gemini-4-carbon-low"), Ok((Backend::Agy, "gemini-4-carbon-low")));
    }

    /// An empty model after the prefix is that backend's default.
    #[test]
    fn empty_model_is_the_backend_default() {
        assert_eq!(route("codex/"), Ok((Backend::Codex, "")));
        assert_eq!(route("agy/"), Ok((Backend::Agy, "")));
    }

    /// Never a silent fallback to another subscription.
    #[test]
    fn unknown_prefix_is_refused() {
        for m in ["anthropic/claude-opus-5", "openai/gpt-4o", "Claude/opus"] {
            assert!(route(m).is_err(), "{m}");
        }
    }

    #[tokio::test]
    async fn run_probe_cmd_preserves_exit_status_and_handles_timeout() {
        let ok = run_probe_cmd("sh", &[], &["-c", "printf hello; printf err >&2"], Duration::from_secs(5))
            .await
            .expect("probe succeeds");
        assert!(ok.status.success());
        assert_eq!(ok.stdout, b"hello");
        assert_eq!(ok.stderr, b"err");

        let nonzero = run_probe_cmd("sh", &[], &["-c", "exit 42"], Duration::from_secs(5))
            .await
            .expect("nonzero exit still returns Output");
        assert_eq!(nonzero.status.code(), Some(42));

        let err = run_probe_cmd("sh", &[], &["-c", "sleep 10"], Duration::from_millis(100))
            .await
            .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
    }
}
