//! Service subcommands. The supervisor — launchd on macOS, systemd on Linux —
//! already restarts and logs; this writes one unit file and calls the
//! supervisor's CLI, it is not a process manager. Everything platform-specific
//! is in `sys`; the subcommands themselves are shared.

use std::process::Command;

const AUTH_TOKEN: &str = "CLAUDE_CODE_OAUTH_TOKEN";
pub const SKIP_CLAUDE: &str = "LLMPIPE_SKIP_CLAUDE";
pub const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
const ROOT_MARKER: &str = ".llmpipe-root";

pub fn skip_claude_val(v: Option<&str>) -> bool {
    v.map(str::trim) == Some("1")
}

pub fn skip_claude() -> bool {
    skip_claude_val(env_var(SKIP_CLAUDE).as_deref())
}

fn home_opt() -> Option<String> {
    env_var("HOME")
}

fn home() -> Result<String, String> {
    home_opt().ok_or_else(|| "HOME is not set".to_string())
}

fn resolve_path(raw: &str, user_home: &str) -> String {
    let expanded = expand_home(raw, user_home);
    if expanded.is_absolute() {
        expanded.to_string_lossy().into_owned()
    } else if let Ok(cwd) = std::env::current_dir() {
        cwd.join(expanded).to_string_lossy().into_owned()
    } else {
        expanded.to_string_lossy().into_owned()
    }
}

fn resolve_data_dir(raw: Option<&str>, user_home: &str) -> String {
    match raw.map(str::trim).filter(|v| !v.is_empty()) {
        Some(v) => resolve_path(v, user_home),
        None => format!("{user_home}/.llmpipe"),
    }
}

fn effective_data_dir_for(user_home: &str) -> String {
    let raw = env_var("LLMPIPE_HOME").or_else(|| unit_env_value("LLMPIPE_HOME"));
    resolve_data_dir(raw.as_deref(), user_home)
}

/// Canonical root data directory: prefers `LLMPIPE_HOME` from the environment,
/// else from the installed service unit, else `{HOME}/.llmpipe`.
pub fn effective_data_dir() -> String {
    let user_home = home_opt().unwrap_or_default();
    effective_data_dir_for(&user_home)
}

/// Alias for `effective_data_dir()` kept for internal callers.
pub fn data_dir() -> String {
    effective_data_dir()
}

fn resolve_install_home(
    env_home: Option<&str>,
    unit_home: Option<&str>,
    user_home: &str,
) -> (String, Option<String>) {
    let explicit = env_home
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .or_else(|| unit_home.map(str::trim).filter(|v| !v.is_empty()));
    let resolved = resolve_data_dir(explicit, user_home);
    let persist = explicit.map(|_| resolved.clone());
    (resolved, persist)
}

/// Unit-first root resolution for destructive maintenance (`uninstall`, `reset`).
/// When the installed service unit specifies `LLMPIPE_HOME`, use it and reject
/// any conflicting shell `LLMPIPE_HOME` so a stray env var cannot redirect cleanup.
fn resolve_maintenance_data_dir(
    env_home: Option<&str>,
    unit_home: Option<&str>,
    user_home: &str,
) -> Result<String, String> {
    if let Some(unit_raw) = unit_home.map(str::trim).filter(|v| !v.is_empty()) {
        let unit_resolved = resolve_data_dir(Some(unit_raw), user_home);
        if let Some(env_raw) = env_home.map(str::trim).filter(|v| !v.is_empty()) {
            let env_resolved = resolve_data_dir(Some(env_raw), user_home);
            if normalize_path(std::path::Path::new(&env_resolved))
                != normalize_path(std::path::Path::new(&unit_resolved))
            {
                return Err(format!(
                    "LLMPIPE_HOME env ({env_resolved}) differs from installed service unit ({unit_resolved}); unset LLMPIPE_HOME or match the installed path"
                ));
            }
        }
        return Ok(unit_resolved);
    }
    Ok(resolve_data_dir(env_home, user_home))
}

fn maintenance_data_dir(user_home: &str) -> Result<String, String> {
    resolve_maintenance_data_dir(
        env_var("LLMPIPE_HOME").as_deref(),
        unit_env_value("LLMPIPE_HOME").as_deref(),
        user_home,
    )
}

pub fn log_path() -> String {
    format!("{}/llmpipe.log", effective_data_dir())
}

/// Rotates `path` in place when its size reaches `max_bytes`: copies to
/// `{path}.1` (overwriting any previous backup so disk usage is capped at
/// `2 * max_bytes`) and truncates the original inode to 0 bytes so the
/// supervisor's open stdout/stderr descriptor keeps writing to it.
pub fn rotate_log_if_needed(path: &std::path::Path, max_bytes: u64) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if meta.len() < max_bytes {
        return false;
    }
    let mut backup = path.as_os_str().to_os_string();
    backup.push(".1");
    let backup = std::path::PathBuf::from(backup);
    if std::fs::copy(path, &backup).is_err() {
        return false;
    }
    std::fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(path)
        .is_ok()
}
/// The supervisor needs the absolute path of the binary it should run.
fn exe() -> String {
    std::env::current_exe().expect("current_exe").to_string_lossy().into_owned()
}

fn run(cmd: &str, args: &[&str]) -> Result<(), String> {
    let out = Command::new(cmd).args(args).output().map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(());
    }
    Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
}

/// An exported-but-empty variable is as good as unset: it would be written to
/// the unit and reported as a token while the CLI treats it as nothing.
fn env_var(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.is_empty())
}

/// Keep the installing shell's PATH: a `claude` installed by nvm, volta or a
/// custom prefix is not on any fixed list, and without it the daemon exits at
/// startup and the supervisor restarts it forever.
fn inherited_path() -> String {
    let mut p = std::env::var("PATH").unwrap_or_default();
    let mut extras = Vec::with_capacity(3);
    if let Some(h) = home_opt() {
        extras.push(format!("{h}/.local/bin"));
    }
    extras.push("/opt/homebrew/bin".into());
    extras.push("/usr/local/bin".into());
    for extra in extras {
        if !p.split(':').any(|d| d == extra) {
            if !p.is_empty() {
                p.push(':');
            }
            p.push_str(&extra);
        }
    }
    p
}

/// The supervisor starts with a bare environment, so anything the daemon needs
/// has to be written into the unit. Carrying the caller's settings over means
/// `LLMPIPE_TOKEN=x llmpipe install` installs an authenticated service rather
/// than silently dropping the token. `CLAUDE_CODE_OAUTH_TOKEN` rides along the
/// same way: the spawned CLI inherits it and authenticates with that static
/// token instead of the user's keychain login.
fn env_block(port: u16, persist_home: Option<&str>) -> String {
    let mut out = sys::env_line("LLMPIPE_PORT", &port.to_string());
    if let Some(home_dir) = persist_home {
        out.push_str(&sys::env_line("LLMPIPE_HOME", home_dir));
    }
    for k in [
        "LLMPIPE_TOKEN",
        "LLMPIPE_MAX_CONCURRENT",
        "LLMPIPE_CWD",
        "LLMPIPE_MODEL",
        "LLMPIPE_TIMEOUT_SECS",
        "LLMPIPE_KEEP_SESSIONS_SECS",
        "LLMPIPE_CODEX_HOME",
        "LLMPIPE_AGY_PROJECT",
        SKIP_CLAUDE,
        AUTH_TOKEN,
    ] {
        if let Some(v) = env_var(k) {
            out.push_str(&sys::env_line(k, &v));
        }
    }
    out.push_str(&sys::env_line("PATH", &inherited_path()));
    out
}

/// launchd: a LaunchAgent plist, driven with `launchctl`.
#[cfg(target_os = "macos")]
mod sys {
    use super::{exe, home, run};

    pub const NAME: &str = "launchd";
    pub const HINT: &str = "";
    const LABEL: &str = "dev.llmpipe.gateway";
    const STOP_TIMEOUT_SECS: u64 = 15;

    pub fn unit_path() -> Result<String, String> {
        Ok(format!("{}/Library/LaunchAgents/{LABEL}.plist", home()?))
    }

    /// Paths and tokens are interpolated into the plist, so they must be escaped.
    fn xml(s: &str) -> String {
        s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    }
    /// One spelling of the key, shared by the writer and `has_key`.
    fn key(k: &str) -> String {
        format!("<key>{k}</key>")
    }
    pub fn env_line(k: &str, v: &str) -> String {
        format!("    {}<string>{}</string>\n", key(k), xml(v))
    }
    pub fn has_key(unit: &str, k: &str) -> bool {
        unit.contains(&key(k))
    }
    pub fn parse_env_value(unit: &str, k: &str) -> Option<String> {
        let needle = key(k);
        let idx = unit.find(&needle)?;
        let rest = unit[idx + needle.len()..].trim_start();
        let after_open = rest.strip_prefix("<string>")?;
        let end = after_open.find("</string>")?;
        let raw = &after_open[..end];
        if raw.is_empty() {
            return None;
        }
        Some(
            raw.replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&quot;", "\"")
                .replace("&apos;", "'")
                .replace("&amp;", "&"),
        )
    }

    pub fn parse_bool_key(unit: &str, k: &str) -> Option<bool> {
        let needle = key(k);
        let idx = unit.find(&needle)?;
        let rest = unit[idx + needle.len()..].trim_start();
        if rest.starts_with("<true/>") || rest.starts_with("<true />") {
            Some(true)
        } else if rest.starts_with("<false/>") || rest.starts_with("<false />") {
            Some(false)
        } else {
            None
        }
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct UnitOpts {
        pub run_at_load: bool,
        pub keep_alive: bool,
    }

    impl Default for UnitOpts {
        fn default() -> Self {
            Self { run_at_load: true, keep_alive: true }
        }
    }

    pub fn parse_unit_opts(existing_unit: Option<&str>) -> UnitOpts {
        let defaults = UnitOpts::default();
        let Some(unit) = existing_unit else {
            return defaults;
        };
        UnitOpts {
            run_at_load: parse_bool_key(unit, "RunAtLoad").unwrap_or(defaults.run_at_load),
            keep_alive: parse_bool_key(unit, "KeepAlive").unwrap_or(defaults.keep_alive),
        }
    }

    /// KeepAlive restarts on crash; RunAtLoad starts it now and at login.
    /// When reinstalling over an existing plist, preserve its RunAtLoad and
    /// KeepAlive booleans unless explicitly overridden.
    pub fn unit(env: &str, log: &str, existing_unit: Option<&str>) -> String {
        let opts = parse_unit_opts(existing_unit);
        let run_at_load = if opts.run_at_load { "<true/>" } else { "<false/>" };
        let keep_alive = if opts.keep_alive { "<true/>" } else { "<false/>" };
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key><array><string>{exe}</string><string>serve</string></array>
  <key>EnvironmentVariables</key><dict>
{env}  </dict>
  <key>RunAtLoad</key>{run_at_load}
  <key>KeepAlive</key>{keep_alive}
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
            exe = xml(&exe()),
            log = xml(log)
        )
    }

    fn domain() -> String {
        format!("gui/{}", unsafe { libc::getuid() })
    }
    fn target() -> String {
        format!("{}/{LABEL}", domain())
    }

    pub(super) fn parse_print_running(stdout: &str) -> bool {
        for line in stdout.lines() {
            let trimmed = line.trim();
            if let Some(state) = trimmed.strip_prefix("state = ") {
                if state.trim() == "running" {
                    return true;
                }
            }
            if let Some(pid) = trimmed.strip_prefix("pid = ") {
                if pid.trim().parse::<u32>().is_ok_and(|n| n > 0) {
                    return true;
                }
            }
        }
        false
    }

    /// True when the job is loaded in the launchd domain (even if stopped).
    pub fn loaded() -> bool {
        run("launchctl", &["print", &target()]).is_ok()
    }

    /// True when the job is loaded in launchd AND currently running
    /// (`state = running` or a positive `pid` in `launchctl print` stdout).
    pub fn running() -> bool {
        let Ok(out) = std::process::Command::new("launchctl")
            .args(["print", &target()])
            .output()
        else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        parse_print_running(&String::from_utf8_lossy(&out.stdout))
    }

    /// `bootout` returns before launchd has actually released the label and
    /// drained the process, so a following `bootstrap` fails with EIO or
    /// `restart` sees the draining process as "already running". Wait up to
    /// 15s for the job to be neither loaded nor running.
    fn wait_gone() -> Result<(), String> {
        let deadline = std::time::Instant::now()
            + std::time::Duration::from_secs(STOP_TIMEOUT_SECS);
        loop {
            if !loaded() && !running() {
                return Ok(());
            }
            if std::time::Instant::now() >= deadline {
                return Err(format!(
                    "gateway did not stop within {STOP_TIMEOUT_SECS}s; retry after active requests finish"
                ));
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }

    /// (Re)load the unit file: install is idempotent.
    pub fn register() -> Result<(), String> {
        let path = unit_path()?;
        if loaded() || running() {
            let _ = run("launchctl", &["bootout", &target()]);
            wait_gone()?;
        }
        run("launchctl", &["bootstrap", &domain(), &path])
    }
    pub fn unregister() {
        let _ = run("launchctl", &["bootout", &target()]);
        let _ = wait_gone();
    }
    /// Ensures the job is loaded and running: bootstraps the plist if not
    /// loaded, then kickstarts it if not yet running (e.g. `RunAtLoad=false`).
    pub fn start() -> Result<(), String> {
        let path = unit_path()?;
        if !loaded() {
            run("launchctl", &["bootstrap", &domain(), &path])?;
        }
        if !running() {
            run("launchctl", &["kickstart", &target()])?;
        }
        Ok(())
    }
    pub fn stop() -> Result<(), String> {
        if let Err(e) = run("launchctl", &["bootout", &target()]) {
            if !loaded() && !running() {
                return Ok(());
            }
            return Err(e);
        }
        wait_gone()
    }
}

/// systemd: a user unit, driven with `systemctl --user`.
#[cfg(target_os = "linux")]
mod sys {
    use super::{exe, home, run};

    pub const NAME: &str = "systemd";
    pub const HINT: &str = "\nuser units stop at logout unless: loginctl enable-linger $USER";
    const UNIT: &str = "llmpipe";
    const STOP_TIMEOUT_SECS: u64 = 15;

    pub fn unit_path() -> Result<String, String> {
        Ok(format!("{}/.config/systemd/user/{UNIT}.service", home()?))
    }

    /// Inside double quotes systemd honours C-style escapes, so only the two
    /// characters that would end or escape the string need attention.
    fn esc(s: &str) -> String {
        s.replace('\\', "\\\\").replace('"', "\\\"")
    }
    fn key(k: &str) -> String {
        format!("Environment=\"{k}=")
    }
    pub fn env_line(k: &str, v: &str) -> String {
        format!("{}{}\"\n", key(k), esc(v))
    }
    pub fn has_key(unit: &str, k: &str) -> bool {
        unit.contains(&key(k))
    }
    pub fn parse_env_value(unit: &str, k: &str) -> Option<String> {
        let prefix = key(k);
        for line in unit.lines() {
            let trimmed = line.trim();
            let Some(rest) = trimmed.strip_prefix(&prefix) else { continue };
            let mut out = String::new();
            let mut chars = rest.chars();
            while let Some(c) = chars.next() {
                if c == '"' {
                    return (!out.is_empty()).then_some(out);
                }
                if c == '\\' {
                    if let Some(next) = chars.next() {
                        out.push(next);
                    }
                } else {
                    out.push(c);
                }
            }
        }
        None
    }

    pub(super) fn unit_body(exe_path: &str, env: &str, log: &str) -> String {
        format!(
            "[Unit]\nDescription=llmpipe gateway\n\n[Service]\nExecStart=\"{exe}\" serve\n{env}Restart=always\nRestartSec=1\nStandardOutput=append:{log}\nStandardError=append:{log}\n\n[Install]\nWantedBy=default.target\n",
            exe = esc(exe_path),
            log = log
        )
    }

    /// Restart=always is KeepAlive; WantedBy=default.target is RunAtLoad.
    pub fn unit(env: &str, log: &str, _existing_unit: Option<&str>) -> String {
        unit_body(&exe(), env, log)
    }

    fn ctl(args: &[&str]) -> Result<(), String> {
        let mut full = vec!["--user"];
        full.extend_from_slice(args);
        run("systemctl", &full)
    }

    pub fn loaded() -> bool {
        running()
    }
    pub fn running() -> bool {
        ctl(&["is-active", "--quiet", UNIT]).is_ok()
    }
    pub fn register() -> Result<(), String> {
        ctl(&["daemon-reload"])?;
        ctl(&["enable", UNIT])?;
        ctl(&["restart", UNIT])
    }
    pub fn unregister() {
        let _ = ctl(&["disable", "--now", UNIT]);
        let _ = ctl(&["daemon-reload"]);
    }
    pub fn start() -> Result<(), String> {
        ctl(&["start", UNIT])
    }
    pub fn stop() -> Result<(), String> {
        ctl(&["stop", UNIT])?;
        let deadline = std::time::Instant::now()
            + std::time::Duration::from_secs(STOP_TIMEOUT_SECS);
        loop {
            if !running() {
                return Ok(());
            }
            if std::time::Instant::now() >= deadline {
                return Err(format!(
                    "gateway did not stop within {STOP_TIMEOUT_SECS}s; retry after active requests finish"
                ));
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }
}

fn registered() -> bool {
    sys::unit_path().is_ok_and(|p| std::path::Path::new(&p).exists())
}

fn validate_install_backends(
    has_auth_token: bool,
    skip_claude: bool,
    claude_ok: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    if skip_claude {
        return Ok(());
    }
    // The daemon's claude has no login of its own, so a unit without the token
    // registers a service that fails every request — and the supervisor keeps
    // it failing. Refuse instead. This also protects an existing token: install
    // rewrites the unit from the shell, so a re-install without the variable
    // would silently drop the only copy.
    if !has_auth_token {
        return Err(format!("{AUTH_TOKEN} not set — run `claude setup-token`, then `{AUTH_TOKEN}=<token> llmpipe install`"));
    }
    // The unit inherits this shell's PATH, so if `claude` is not findable now
    // the daemon would start, exit, and be restarted forever.
    claude_ok().map_err(|e| format!("`claude` not runnable: {e}"))?;
    Ok(())
}

fn start_auth_check(has_auth_token: bool, skip_claude: bool) -> Result<(), String> {
    if !has_auth_token && !skip_claude {
        return Err(format!("the service file has no {AUTH_TOKEN}; run `llmpipe install` again with it"));
    }
    Ok(())
}

pub fn install(port: u16) -> Result<(), String> {
    validate_install_backends(
        env_var(AUTH_TOKEN).is_some(),
        skip_claude(),
        || run("claude", &["--version"]),
    )?;
    let h = home()?;
    let unit_path = sys::unit_path()?;
    let existing_unit = std::fs::read_to_string(&unit_path).ok();
    let existing_home = existing_unit
        .as_deref()
        .and_then(|u| sys::parse_env_value(u, "LLMPIPE_HOME"));
    let (root, persist_home) = resolve_install_home(
        env_var("LLMPIPE_HOME").as_deref(),
        existing_home.as_deref(),
        &h,
    );
    ensure_safe_install_dir(&root, &h)?;
    let log = format!("{root}/llmpipe.log");
    if let Some(dir) = std::path::Path::new(&unit_path).parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    std::fs::set_permissions(&root, std::os::unix::fs::PermissionsExt::from_mode(0o700))
        .map_err(|e| e.to_string())?;
    std::fs::write(std::path::Path::new(&root).join(ROOT_MARKER), "llmpipe\n")
        .map_err(|e| e.to_string())?;

    // The unit holds the token in plain text, so it is the owner's alone; the
    // supervisor reads it as the user (systemd) or as root (launchd).
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&unit_path)
            .map_err(|e| e.to_string())?;
        let unit_contents = sys::unit(
            &env_block(port, persist_home.as_deref()),
            &log,
            existing_unit.as_deref(),
        );
        f.write_all(unit_contents.as_bytes()).map_err(|e| e.to_string())?;
        // create() leaves an existing file's mode alone.
        std::fs::set_permissions(&unit_path, std::os::unix::fs::PermissionsExt::from_mode(0o600)).map_err(|e| e.to_string())?;
    }

    sys::register()?;
    println!("registered with {} on port {port}\nunit: {unit_path}\nlog: {log}{}", sys::NAME, sys::HINT);
    Ok(())
}

fn normalize_path(path: &std::path::Path) -> std::path::PathBuf {
    if let Ok(canon) = std::fs::canonicalize(path) {
        return canon;
    }
    let mut out = std::path::PathBuf::new();
    for comp in path.components() {
        match comp {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if matches!(out.components().next_back(), Some(std::path::Component::Normal(_))) {
                    out.pop();
                } else if !matches!(out.components().next_back(), Some(std::path::Component::RootDir)) {
                    out.push(comp.as_os_str());
                }
            }
            _ => out.push(comp.as_os_str()),
        }
    }
    // Canonicalize the longest existing ancestor so symlinked prefixes (e.g. /var -> /private/var)
    // match even when the leaf directory has not been created yet.
    let mut tail = Vec::new();
    let mut cur = out.as_path();
    while !cur.exists() {
        let Some(name) = cur.file_name() else { break };
        tail.push(name.to_os_string());
        let Some(parent) = cur.parent() else { break };
        cur = parent;
    }
    if let Ok(mut base) = std::fs::canonicalize(cur) {
        for name in tail.into_iter().rev() {
            base.push(name);
        }
        return base;
    }
    out
}

fn expand_home(path: &str, user_home: &str) -> std::path::PathBuf {
    if let Some(rest) = path.strip_prefix("~/") {
        std::path::Path::new(user_home).join(rest)
    } else if path == "~" {
        std::path::PathBuf::from(user_home)
    } else {
        std::path::PathBuf::from(path)
    }
}

/// Rejects empty, `/`, `$HOME`, personal CLI config dirs, and common user
/// folders so `install`, `reset`, and `uninstall` can never target them.
pub(crate) fn validate_data_dir(dir: &str, user_home: &str) -> Result<(), String> {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return Err("LLMPIPE_HOME cannot be empty".into());
    }
    let resolved = normalize_path(&expand_home(trimmed, user_home));
    if resolved == normalize_path(std::path::Path::new("/")) {
        return Err(format!("refusing unsafe LLMPIPE_HOME: {dir}"));
    }
    if !user_home.is_empty() {
        let home_path = std::path::Path::new(user_home);
        let forbidden = [
            home_path.to_path_buf(),
            home_path.join(".codex"),
            home_path.join(".claude"),
            home_path.join("Desktop"),
            home_path.join("Documents"),
            home_path.join("Downloads"),
        ];
        if forbidden.iter().any(|f| resolved == normalize_path(f)) {
            return Err(format!("refusing unsafe LLMPIPE_HOME: {dir}"));
        }
    }
    Ok(())
}

/// True when `dir` is an owned llmpipe data root (contains `.llmpipe-root`).
pub(crate) fn is_owned_data_dir(dir: &str, user_home: &str) -> bool {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return false;
    }
    expand_home(trimmed, user_home).join(ROOT_MARKER).exists()
}

/// Validates `dir` for `install`: rejects forbidden system/user folders and any
/// existing non-empty directory that is not already an owned llmpipe data root.
pub(crate) fn ensure_safe_install_dir(dir: &str, user_home: &str) -> Result<(), String> {
    validate_data_dir(dir, user_home)?;
    let expanded = expand_home(dir.trim(), user_home);
    if !expanded.exists() {
        return Ok(());
    }
    if !expanded.is_dir() {
        return Err(format!("LLMPIPE_HOME exists and is not a directory: {dir}"));
    }
    if is_owned_data_dir(dir, user_home) {
        return Ok(());
    }
    let mut entries = std::fs::read_dir(&expanded).map_err(|e| e.to_string())?;
    if entries.next().is_some() {
        return Err(format!(
            "refusing to install into non-empty directory without {ROOT_MARKER}: {dir} — choose an empty or new folder (e.g. /Volumes/SSD/llmpipe instead of /Volumes/SSD)"
        ));
    }
    Ok(())
}

/// Guard against touching the user's personal `~/.codex` if `LLMPIPE_CODEX_HOME`
/// was pointed at it.
pub(crate) fn is_personal_codex_home(codex_home: &str, user_home: &str) -> bool {
    let expanded = expand_home(codex_home, user_home);
    let personal = std::path::Path::new(user_home).join(".codex");
    normalize_path(&expanded) == normalize_path(&personal)
}

/// True only when `root_dir` is a valid data dir and `path` resolves strictly
/// inside it.
pub(crate) fn is_managed_under(path: &str, root_dir: &str, user_home: &str) -> bool {
    if validate_data_dir(root_dir, user_home).is_err() {
        return false;
    }
    let resolved = normalize_path(&expand_home(path, user_home));
    let root = normalize_path(&expand_home(root_dir, user_home));
    resolved.starts_with(&root) && resolved != root
}

/// True only when `path` resolves strictly inside the effective data dir.
/// Prevents `uninstall`, `reset`, and startup sweeps from recursively deleting
/// arbitrary custom directories such as `$HOME`, `/tmp`, or `~/.codex`.
pub(crate) fn is_managed_llmpipe_dir(path: &str, user_home: &str) -> bool {
    let root = effective_data_dir_for(user_home);
    is_managed_under(path, &root, user_home)
}

pub fn uninstall() -> Result<(), String> {
    // Resolve paths from the unit before unregistering and deleting it.
    let h = home()?;
    let unit_path = sys::unit_path()?;
    let root = maintenance_data_dir(&h)?;
    validate_data_dir(&root, &h)?;
    let owned = is_owned_data_dir(&root, &h);
    let codex_home = match unit_env_value("LLMPIPE_CODEX_HOME").or_else(|| env_var("LLMPIPE_CODEX_HOME")) {
        Some(v) => resolve_path(&v, &h),
        None => format!("{root}/codex"),
    };
    let log_file = format!("{root}/llmpipe.log");
    let log_backup = format!("{root}/llmpipe.log.1");

    sys::unregister();
    match std::fs::remove_file(&unit_path) {
        Ok(_) => println!("unregistered from {}", sys::NAME),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => println!("not registered"),
        Err(e) => return Err(e.to_string()),
    }
    // Nothing here outlives the service: the CLI config dirs hold only the
    // daemon's transcripts and state, the log only helps diagnose a running
    // daemon. The log is removed rather than emptied — safe here, unlike in
    // `clean`, because the daemon holding the descriptor is already gone. Say
    // what went, so it is not a silent deletion, and only what actually went.
    if owned {
        let claude_dir = format!("{root}/claude");
        if std::fs::remove_dir_all(&claude_dir).is_ok() {
            println!("removed {claude_dir}");
        }
        if is_managed_under(&codex_home, &root, &h) {
            if std::fs::remove_dir_all(&codex_home).is_ok() {
                println!("removed {codex_home}");
            }
        } else if is_personal_codex_home(&codex_home, &h) {
            println!("skipped {codex_home} (personal codex home)");
        } else {
            for name in ["llmpipe-framing.md", "llmpipe-catalog.json"] {
                let p = std::path::Path::new(&codex_home).join(name);
                if std::fs::remove_file(&p).is_ok() {
                    println!("removed {}", p.display());
                }
            }
            println!("left custom codex home {codex_home} intact (outside {root}/)");
        }
        let cwd = format!("{root}/cwd");
        if std::fs::remove_dir_all(&cwd).is_ok() {
            println!("removed {cwd}");
        }
        let models_cache = format!("{root}/models-cache.json");
        if std::fs::remove_file(&models_cache).is_ok() {
            println!("removed {models_cache}");
        }
        let routing_cfg = format!("{root}/routing.json");
        if std::fs::remove_file(&routing_cfg).is_ok() {
            println!("removed {routing_cfg}");
        }
    } else {
        println!("skipped recursive cleanup under {root} (missing {ROOT_MARKER})");
    }
    let agy_agent = format!("{h}/.gemini/config/agents/llmpipe.md");
    if std::fs::remove_file(&agy_agent).is_ok() {
        println!("removed {agy_agent}");
    }
    let bytes = std::fs::metadata(&log_file).map(|m| m.len()).unwrap_or(0)
        + std::fs::metadata(&log_backup).map(|m| m.len()).unwrap_or(0);
    let removed_main = std::fs::remove_file(&log_file).is_ok();
    let removed_backup = std::fs::remove_file(&log_backup).is_ok();
    if removed_main || removed_backup {
        println!("removed the log ({})", human(bytes));
    }
    if owned {
        let marker = format!("{root}/{ROOT_MARKER}");
        let _ = std::fs::remove_file(&marker);
        let ds_store = format!("{root}/.DS_Store");
        let _ = std::fs::remove_file(&ds_store);
        if std::fs::remove_dir(&root).is_ok() {
            println!("removed {root}");
        }
    }
    Ok(())
}

pub fn start() -> Result<(), String> {
    if !registered() {
        return Err("not registered — run `llmpipe install` first".into());
    }
    // A unit written before the token existed would start a daemon that fails
    // every request; only a re-install can fix it, so say so here rather than
    // in the log.
    let skip = skip_claude_val(unit_env_value(SKIP_CLAUDE).as_deref());
    start_auth_check(unit_has(AUTH_TOKEN), skip)?;
    if sys::running() {
        println!("already running");
        return Ok(());
    }
    sys::start()?;
    println!("started");
    Ok(())
}

pub fn stop() -> Result<(), String> {
    if !sys::running() && !sys::loaded() {
        println!("already stopped");
        return Ok(());
    }
    sys::stop()?;
    println!("stopped");
    Ok(())
}

/// Empty the log in place. Deleting it looks equivalent and is not: the
/// supervisor holds an open descriptor, so after an unlink the daemon writes
/// into an inode with no name and every later line is lost — verified, the
/// file never comes back and the writes vanish silently. Writing an empty file
/// keeps the descriptor valid.
fn truncate_log_at(path: &str) -> Result<u64, String> {
    let mut freed = 0u64;
    if let Ok(meta) = std::fs::metadata(path) {
        freed += meta.len();
        std::fs::OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(path)
            .map_err(|e| e.to_string())?;
    }
    let backup = format!("{path}.1");
    if let Ok(meta) = std::fs::metadata(&backup) {
        let len = meta.len();
        if std::fs::remove_file(&backup).is_ok() {
            freed += len;
        }
    }
    Ok(freed)
}

pub fn truncate_log() -> Result<u64, String> {
    truncate_log_at(&log_path())
}

/// Bytes and lines, for `status`.
pub fn log_size() -> (u64, usize) {
    let path = log_path();
    let bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    let lines = std::fs::read_to_string(&path).map(|s| s.lines().count()).unwrap_or(0);
    (bytes, lines)
}

fn clear_dir(path: &std::path::Path) -> Result<bool, String> {
    match std::fs::remove_dir_all(path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("failed to clear {}: {e}", path.display())),
    }
}

/// `llmpipe reset` — clear all session transcripts, codex rollouts, cwd, and
/// truncate the log while preserving logins, the service unit, and the binary.
pub fn reset() -> Result<(), String> {
    let h = home()?;
    let root = maintenance_data_dir(&h)?;
    validate_data_dir(&root, &h)?;
    let owned = is_owned_data_dir(&root, &h);
    let codex_home = match unit_env_value("LLMPIPE_CODEX_HOME").or_else(|| env_var("LLMPIPE_CODEX_HOME")) {
        Some(v) => resolve_path(&v, &h),
        None => format!("{root}/codex"),
    };

    let was_running = sys::running();
    if was_running {
        sys::stop()?;
    }
    let mut errors: Vec<String> = Vec::new();

    if owned {
        let claude_projects = std::path::Path::new(&root).join("claude").join("projects");
        match clear_dir(&claude_projects) {
            Ok(true) => println!("cleared {}", claude_projects.display()),
            Ok(false) => {}
            Err(e) => errors.push(e),
        }

        if is_managed_under(&codex_home, &root, &h) {
            let codex_sessions = std::path::Path::new(&codex_home).join("sessions");
            match clear_dir(&codex_sessions) {
                Ok(true) => println!("cleared {}", codex_sessions.display()),
                Ok(false) => {}
                Err(e) => errors.push(e),
            }
        } else {
            println!("skipped {codex_home}/sessions (outside {root}/)");
        }

        let cwd = std::path::Path::new(&root).join("cwd");
        match clear_dir(&cwd) {
            Ok(true) => {
                if let Err(e) = std::fs::create_dir_all(&cwd) {
                    errors.push(format!("failed to recreate {}: {e}", cwd.display()));
                } else {
                    println!("cleared {}", cwd.display());
                }
            }
            Ok(false) => {}
            Err(e) => errors.push(e),
        }
    } else {
        println!("skipped recursive cleanup under {root} (missing {ROOT_MARKER})");
    }

    let models_cache = std::path::Path::new(&root).join("models-cache.json");
    match std::fs::remove_file(&models_cache) {
        Ok(()) => println!("cleared {}", models_cache.display()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => errors.push(format!("failed to clear {}: {e}", models_cache.display())),
    }

    match truncate_log_at(&format!("{root}/llmpipe.log")) {
        Ok(freed) => println!("log: freed {}", human(freed)),
        Err(e) => errors.push(e),
    }

    if was_running {
        match sys::start() {
            Ok(()) => println!("restarted"),
            Err(e) => errors.push(format!("failed to restart: {e}")),
        }
    }

    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

const DEFAULT_KEEP_SESSIONS_SECS: u64 = 24 * 3600;

fn parse_keep_sessions_secs(env_val: Option<&str>, unit_val: Option<&str>) -> u64 {
    env_val
        .and_then(|s| s.trim().parse::<u64>().ok())
        .or_else(|| unit_val.and_then(|s| s.trim().parse::<u64>().ok()))
        .unwrap_or(DEFAULT_KEEP_SESSIONS_SECS)
}

fn keep_sessions_secs() -> u64 {
    parse_keep_sessions_secs(
        env_var("LLMPIPE_KEEP_SESSIONS_SECS").as_deref(),
        unit_env_value("LLMPIPE_KEEP_SESSIONS_SECS").as_deref(),
    )
}

fn format_keep_window(secs: u64) -> String {
    if secs > 0 && secs.is_multiple_of(3600) {
        format!("{}h", secs / 3600)
    } else if secs > 0 && secs.is_multiple_of(60) {
        format!("{}m", secs / 60)
    } else {
        format!("{secs}s")
    }
}

/// `llmpipe clean` — reclaim what the daemon leaves behind, without touching
/// sessions that could still be resumed.
pub fn clean(cwd: &str) -> Result<(), String> {
    let freed = truncate_log()?;
    let keep_secs = keep_sessions_secs();
    let keep = std::time::Duration::from_secs(keep_secs);
    let swept = crate::session::sweep(cwd, keep);

    let user_home = home_opt().unwrap_or_default();
    let root = effective_data_dir_for(&user_home);
    let codex_home = match env_var("LLMPIPE_CODEX_HOME").or_else(|| unit_env_value("LLMPIPE_CODEX_HOME")) {
        Some(v) => resolve_path(&v, &user_home),
        None => format!("{root}/codex"),
    };
    let codex_swept = if is_managed_under(&codex_home, &root, &user_home) {
        crate::session::sweep_dir(std::path::Path::new(&codex_home).join("sessions").as_path(), keep)
    } else {
        0
    };

    println!("log: freed {}", human(freed));
    println!(
        "sessions: swept {swept} cold transcripts (kept anything from the last {})",
        format_keep_window(keep_secs)
    );
    if codex_swept > 0 {
        println!("codex: swept {codex_swept} cold sessions");
    }
    Ok(())
}

pub fn status(port: u16, cwd: &str) {
    let (bytes, lines) = log_size();
    println!("registered: {} ({})", registered(), sys::NAME);
    println!("running:    {}", sys::running());
    println!("port:       {port}");
    println!("log:        {} ({}, {lines} lines)", log_path(), human(bytes));
    let (n, size) = crate::session::disk_use(cwd);
    println!("sessions:   {n} transcripts ({})", human(size));
    println!("auth:       {}", auth_status(true));
}

fn unit_has(k: &str) -> bool {
    sys::unit_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .is_some_and(|u| sys::has_key(&u, k))
}

fn unit_env_value(k: &str) -> Option<String> {
    let path = sys::unit_path().ok()?;
    let unit = std::fs::read_to_string(path).ok()?;
    sys::parse_env_value(&unit, k)
}

pub fn unit_env(k: &str) -> Option<String> {
    unit_env_value(k)
}

/// How the spawned CLI authenticates. It runs under its own config dir with no
/// login, so the static token is the only source — from the unit file for the
/// daemon, from this process's environment for a foreground `serve`. Reported,
/// not verified: llmpipe never uses the value, and a revoked or expired token
/// looks the same here until a request fails.
pub fn auth_status(daemon: bool) -> String {
    let skipped = if daemon {
        skip_claude_val(unit_env_value(SKIP_CLAUDE).as_deref())
    } else {
        skip_claude()
    };
    if skipped {
        return format!("claude disabled ({SKIP_CLAUDE}=1)");
    }
    let present = if daemon { unit_has(AUTH_TOKEN) } else { env_var(AUTH_TOKEN).is_some() };
    if present {
        format!("static token ({AUTH_TOKEN}{})", if daemon { " in the service file" } else { "" })
    } else {
        format!("NONE — run `claude setup-token`, then `{AUTH_TOKEN}=<token> llmpipe install`")
    }
}

fn human(b: u64) -> String {
    match b {
        0..=1023 => format!("{b} B"),
        1024..=1_048_575 => format!("{:.1} KB", b as f64 / 1024.0),
        _ => format!("{:.1} MB", b as f64 / 1_048_576.0),
    }
}

#[cfg(test)]
mod trimming {
    use super::*;

    #[test]
    fn sizes_render_at_each_scale() {
        assert_eq!(human(0), "0 B");
        assert_eq!(human(999), "999 B");
        assert_eq!(human(1024), "1.0 KB");
        assert_eq!(human(1_048_576), "1.0 MB");
    }

    /// Emptying must keep the same inode: the supervisor writes through an open
    /// descriptor, and a fresh file would silently swallow every later line.
    #[test]
    fn emptying_keeps_the_same_file() {
        let p = std::env::temp_dir().join(format!("llmpipe-trunc-{}", std::process::id()));
        std::fs::write(&p, "one\ntwo\n").unwrap();
        let before = std::fs::metadata(&p).unwrap();
        std::fs::write(&p, "").unwrap();
        let after = std::fs::metadata(&p).unwrap();
        let same = {
            use std::os::unix::fs::MetadataExt;
            before.ino() == after.ino()
        };
        std::fs::remove_file(&p).ok();
        assert!(same, "rewriting replaced the file instead of emptying it");
        assert_eq!(after.len(), 0);
    }

    #[test]
    fn rotate_log_if_needed_rotates_and_truncates_in_place() {
        use std::os::unix::fs::MetadataExt;

        let dir = std::env::temp_dir().join(format!("llmpipe-rot-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let log = dir.join("llmpipe.log");
        let backup = dir.join("llmpipe.log.1");

        // Below threshold: no rotation.
        std::fs::write(&log, "small").unwrap();
        assert!(!rotate_log_if_needed(&log, 16));
        assert!(!backup.exists());

        // Reach threshold: copies to .1 and truncates original inode in place.
        let first = "0123456789abcdef-first";
        std::fs::write(&log, first).unwrap();
        let ino_before = std::fs::metadata(&log).unwrap().ino();
        assert!(rotate_log_if_needed(&log, 16));
        let meta_after = std::fs::metadata(&log).unwrap();
        assert_eq!(meta_after.len(), 0);
        assert_eq!(meta_after.ino(), ino_before, "rotation must truncate in place");
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), first);

        // Second rotation overwrites .1 and keeps the same inode.
        let second = "0123456789abcdef-second";
        std::fs::write(&log, second).unwrap();
        assert!(rotate_log_if_needed(&log, 16));
        let meta_after_second = std::fs::metadata(&log).unwrap();
        assert_eq!(meta_after_second.len(), 0);
        assert_eq!(meta_after_second.ino(), ino_before, "second rotation must truncate in place");
        assert_eq!(std::fs::read_to_string(&backup).unwrap(), second);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod units {
    use super::*;

    /// The value is interpolated into the unit verbatim except for escaping, and
    /// the reader must find the key the writer wrote.
    #[test]
    fn env_line_escapes_and_round_trips() {
        let line = sys::env_line("K", "a\"b<c>&\\d");
        assert!(sys::has_key(&line, "K"));
        assert!(!sys::has_key(&line, "KK"));
        #[cfg(target_os = "macos")]
        assert_eq!(line, "    <key>K</key><string>a\"b&lt;c&gt;&amp;\\d</string>\n");
        #[cfg(target_os = "linux")]
        assert_eq!(line, "Environment=\"K=a\\\"b<c>&\\\\d\"\n");
    }

    #[test]
    fn personal_codex_home_guard() {
        let user_home = "/Users/example";
        assert!(is_personal_codex_home("/Users/example/.codex", user_home));
        assert!(is_personal_codex_home("/Users/example/.codex/", user_home));
        assert!(is_personal_codex_home("/Users/example/./.codex", user_home));
        assert!(is_personal_codex_home("/Users/example/sub/../.codex", user_home));
        assert!(is_personal_codex_home("~/.codex", user_home));
        assert!(is_personal_codex_home("~/.codex/", user_home));
        assert!(!is_personal_codex_home("/Users/example/.llmpipe/codex", user_home));
        assert!(!is_personal_codex_home("/Users/example/.codex-llmpipe", user_home));
    }

    #[test]
    fn managed_llmpipe_dir_only_allows_strict_children() {
        let user_home = "/Users/example";
        let root = "/Users/example/.llmpipe";
        assert!(is_managed_under("/Users/example/.llmpipe/codex", root, user_home));
        assert!(is_managed_under("~/.llmpipe/codex", root, user_home));
        assert!(is_managed_under("/Users/example/.llmpipe/custom/codex", root, user_home));
        assert!(!is_managed_under("/Users/example/.llmpipe", root, user_home));
        assert!(!is_managed_under("/Users/example/.llmpipe/../.codex", root, user_home));
        assert!(!is_managed_under("/Users/example", root, user_home));
        assert!(!is_managed_under("~", root, user_home));
        assert!(!is_managed_under("/tmp", root, user_home));
        assert!(!is_managed_under("/Users/example/.codex", root, user_home));
        assert!(!is_managed_under("~/.codex", root, user_home));
        assert!(!is_managed_under("/Users/example/.llmpipe-other/codex", root, user_home));
        assert!(is_managed_under("/Volumes/SSD/llmpipe/codex", "/Volumes/SSD/llmpipe", user_home));
        assert!(!is_managed_under("/Volumes/SSD/llmpipe", "/Volumes/SSD/llmpipe", user_home));
        assert!(!is_managed_under("/Users/example/.llmpipe/codex", "/Users/example", user_home));
    }

    #[test]
    fn validate_data_dir_rejects_unsafe_and_accepts_custom() {
        let user_home = "/Users/example";
        assert!(validate_data_dir("", user_home).is_err());
        assert!(validate_data_dir("   ", user_home).is_err());
        assert!(validate_data_dir("/", user_home).is_err());
        assert!(validate_data_dir("/Users/example", user_home).is_err());
        assert!(validate_data_dir("~", user_home).is_err());
        assert!(validate_data_dir("~/.codex", user_home).is_err());
        assert!(validate_data_dir("/Users/example/.codex/", user_home).is_err());
        assert!(validate_data_dir("~/.claude", user_home).is_err());
        assert!(validate_data_dir("~/Desktop", user_home).is_err());
        assert!(validate_data_dir("~/Documents", user_home).is_err());
        assert!(validate_data_dir("~/Downloads", user_home).is_err());

        assert!(validate_data_dir("~/.llmpipe", user_home).is_ok());
        assert!(validate_data_dir("/Users/example/.llmpipe", user_home).is_ok());
        assert!(validate_data_dir("/Volumes/SSD/llmpipe", user_home).is_ok());
    }

    #[test]
    fn parse_env_value_reads_written_and_formatted_units() {
        let line = sys::env_line("LLMPIPE_HOME", "/Volumes/My SSD & Co/llmpipe");
        assert_eq!(
            sys::parse_env_value(&line, "LLMPIPE_HOME").as_deref(),
            Some("/Volumes/My SSD & Co/llmpipe")
        );
        assert_eq!(sys::parse_env_value(&line, "LLMPIPE_CODEX_HOME"), None);

        #[cfg(target_os = "macos")]
        {
            let multiline = "\t\t<key>LLMPIPE_HOME</key>\n\t\t<string>/Volumes/SSD/llmpipe</string>\n";
            assert_eq!(
                sys::parse_env_value(multiline, "LLMPIPE_HOME").as_deref(),
                Some("/Volumes/SSD/llmpipe")
            );
        }
    }

    #[test]
    fn ensure_safe_install_dir_enforces_root_marker() {
        let base = std::env::temp_dir().join(format!("llmpipe-marker-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let fake_home = base.join("home");
        std::fs::create_dir_all(&fake_home).unwrap();
        let fake_home_str = fake_home.to_string_lossy().to_string();

        // Non-existent directory is allowed.
        let fresh = base.join("fresh");
        assert!(ensure_safe_install_dir(&fresh.to_string_lossy(), &fake_home_str).is_ok());

        // Empty existing directory is allowed.
        let empty = base.join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert!(ensure_safe_install_dir(&empty.to_string_lossy(), &fake_home_str).is_ok());

        // Non-empty directory without .llmpipe-root is rejected.
        let unowned = base.join("unowned");
        std::fs::create_dir_all(&unowned).unwrap();
        std::fs::write(unowned.join("important.txt"), "keep").unwrap();
        assert!(ensure_safe_install_dir(&unowned.to_string_lossy(), &fake_home_str).is_err());
        assert!(!is_owned_data_dir(&unowned.to_string_lossy(), &fake_home_str));

        // Non-empty directory WITH .llmpipe-root is accepted.
        std::fs::write(unowned.join(ROOT_MARKER), "llmpipe\n").unwrap();
        assert!(ensure_safe_install_dir(&unowned.to_string_lossy(), &fake_home_str).is_ok());
        assert!(is_owned_data_dir(&unowned.to_string_lossy(), &fake_home_str));

        // Non-empty {HOME}/.llmpipe without .llmpipe-root is also rejected until marked.
        let default_dir = fake_home.join(".llmpipe");
        std::fs::create_dir_all(&default_dir).unwrap();
        std::fs::write(default_dir.join("llmpipe.log"), "old log").unwrap();
        assert!(ensure_safe_install_dir(&default_dir.to_string_lossy(), &fake_home_str).is_err());
        assert!(!is_owned_data_dir(&default_dir.to_string_lossy(), &fake_home_str));
        std::fs::write(default_dir.join(ROOT_MARKER), "llmpipe\n").unwrap();
        assert!(ensure_safe_install_dir(&default_dir.to_string_lossy(), &fake_home_str).is_ok());
        assert!(is_owned_data_dir(&default_dir.to_string_lossy(), &fake_home_str));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_maintenance_data_dir_prefers_unit_and_rejects_mismatch() {
        let user_home = "/Users/example";
        assert_eq!(
            resolve_maintenance_data_dir(None, Some("/Volumes/SSD/llmpipe"), user_home).unwrap(),
            "/Volumes/SSD/llmpipe"
        );
        assert_eq!(
            resolve_maintenance_data_dir(
                Some("/Volumes/SSD/llmpipe/"),
                Some("/Volumes/SSD/llmpipe"),
                user_home
            )
            .unwrap(),
            "/Volumes/SSD/llmpipe"
        );
        assert!(
            resolve_maintenance_data_dir(
                Some("/Volumes/Other/llmpipe"),
                Some("/Volumes/SSD/llmpipe"),
                user_home
            )
            .is_err()
        );
        assert_eq!(
            resolve_maintenance_data_dir(Some("/Volumes/SSD/llmpipe"), None, user_home).unwrap(),
            "/Volumes/SSD/llmpipe"
        );
        assert_eq!(
            resolve_maintenance_data_dir(None, None, user_home).unwrap(),
            "/Users/example/.llmpipe"
        );
    }

    #[test]
    fn skip_claude_logic_enforces_token_by_default_and_allows_codex_or_agy_when_skipped() {
        assert!(!skip_claude_val(None));
        assert!(!skip_claude_val(Some("")));
        assert!(!skip_claude_val(Some("0")));
        assert!(!skip_claude_val(Some("true")));
        assert!(skip_claude_val(Some("1")));
        assert!(skip_claude_val(Some(" 1 ")));

        // Default (not skipping Claude): requires AUTH_TOKEN and runnable claude.
        assert!(validate_install_backends(false, false, || Ok(())).is_err());
        assert!(validate_install_backends(true, false, || Err("missing".into())).is_err());
        assert!(validate_install_backends(true, false, || Ok(())).is_ok());

        // Skipping Claude: succeeds without AUTH_TOKEN or claude even if no CLI is installed yet.
        assert!(validate_install_backends(false, true, || Err("missing".into())).is_ok());

        // Start check: requires AUTH_TOKEN unless LLMPIPE_SKIP_CLAUDE=1 is in the unit.
        assert!(start_auth_check(false, false).is_err());
        assert!(start_auth_check(true, false).is_ok());
        assert!(start_auth_check(false, true).is_ok());

        // Unit env round-trip for LLMPIPE_SKIP_CLAUDE.
        let line = sys::env_line(SKIP_CLAUDE, "1");
        assert!(skip_claude_val(sys::parse_env_value(&line, SKIP_CLAUDE).as_deref()));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn parse_print_running_distinguishes_loaded_stopped_from_running() {
        let running_sample = "\
gui/501/dev.llmpipe.gateway = {
\tactive count = 1
\ttype = LaunchAgent
\tstate = running
\tpid = 48291
}";
        assert!(sys::parse_print_running(running_sample));

        let pid_only_sample = "\
gui/501/dev.llmpipe.gateway = {
\tstate = spawning
\tpid = 42
}";
        assert!(sys::parse_print_running(pid_only_sample));

        let stopped_sample = "\
gui/501/dev.llmpipe.gateway = {
\tactive count = 0
\ttype = LaunchAgent
\tstate = not running
}";
        assert!(!sys::parse_print_running(stopped_sample));

        let waiting_zero_pid = "\
gui/501/dev.llmpipe.gateway = {
\tstate = waiting
\tpid = 0
}";
        assert!(!sys::parse_print_running(waiting_zero_pid));

        assert!(!sys::parse_print_running(""));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn unit_preserves_run_at_load_and_keep_alive_from_existing_plist() {
        let fresh = sys::unit("", "/tmp/llmpipe.log", None);
        assert_eq!(sys::parse_bool_key(&fresh, "RunAtLoad"), Some(true));
        assert_eq!(sys::parse_bool_key(&fresh, "KeepAlive"), Some(true));

        let disabled_plist = "\
<dict>
  <key>RunAtLoad</key>
  <false/>
  <key>KeepAlive</key><false />
</dict>";
        let reinstalled = sys::unit("", "/tmp/llmpipe.log", Some(disabled_plist));
        assert_eq!(sys::parse_bool_key(&reinstalled, "RunAtLoad"), Some(false));
        assert_eq!(sys::parse_bool_key(&reinstalled, "KeepAlive"), Some(false));

        let mixed_plist = "<dict><key>RunAtLoad</key><false/><key>KeepAlive</key><true/></dict>";
        let mixed = sys::unit("", "/tmp/llmpipe.log", Some(mixed_plist));
        assert_eq!(sys::parse_bool_key(&mixed, "RunAtLoad"), Some(false));
        assert_eq!(sys::parse_bool_key(&mixed, "KeepAlive"), Some(true));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn systemd_unit_quotes_and_escapes_exec_start() {
        let body = sys::unit_body("/opt/my \"bin\"/llmpipe", "", "/tmp/llmpipe.log");
        assert!(body.contains("ExecStart=\"/opt/my \\\"bin\\\"/llmpipe\" serve\n"));
    }

    #[test]
    fn resolve_install_home_inherits_existing_unit_and_allows_env_override() {
        let user_home = "/Users/example";
        assert_eq!(
            resolve_install_home(None, Some("/Volumes/SSD/llmpipe"), user_home),
            ("/Volumes/SSD/llmpipe".into(), Some("/Volumes/SSD/llmpipe".into()))
        );
        assert_eq!(
            resolve_install_home(
                Some("/Volumes/New/llmpipe"),
                Some("/Volumes/SSD/llmpipe"),
                user_home
            ),
            ("/Volumes/New/llmpipe".into(), Some("/Volumes/New/llmpipe".into()))
        );
        assert_eq!(
            resolve_install_home(None, None, user_home),
            ("/Users/example/.llmpipe".into(), None)
        );
    }

    #[test]
    fn keep_sessions_secs_prefers_env_then_unit_then_default() {
        assert_eq!(parse_keep_sessions_secs(Some("3600"), Some("7200")), 3600);
        assert_eq!(parse_keep_sessions_secs(None, Some("7200")), 7200);
        assert_eq!(parse_keep_sessions_secs(Some("bad"), Some("7200")), 7200);
        assert_eq!(parse_keep_sessions_secs(Some("bad"), Some("nope")), DEFAULT_KEEP_SESSIONS_SECS);
        assert_eq!(parse_keep_sessions_secs(None, None), DEFAULT_KEEP_SESSIONS_SECS);
        assert_eq!(format_keep_window(24 * 3600), "24h");
        assert_eq!(format_keep_window(1800), "30m");
        assert_eq!(format_keep_window(45), "45s");
    }
}
