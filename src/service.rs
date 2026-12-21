//! Service subcommands. The supervisor — launchd on macOS, systemd on Linux —
//! already restarts and logs; this writes one unit file and calls the
//! supervisor's CLI, it is not a process manager. Everything platform-specific
//! is in `sys`; the subcommands themselves are shared.

use std::process::Command;

const AUTH_TOKEN: &str = "CLAUDE_CODE_OAUTH_TOKEN";

fn home() -> String {
    std::env::var("HOME").expect("HOME")
}
fn log_path() -> String {
    format!("{}/.llmpipe/llmpipe.log", home())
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
    for extra in [format!("{}/.local/bin", home()), "/opt/homebrew/bin".into(), "/usr/local/bin".into()] {
        if !p.split(':').any(|d| d == extra) {
            p.push(':');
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
fn env_block(port: u16) -> String {
    let mut out = sys::env_line("LLMPIPE_PORT", &port.to_string());
    for k in [
        "LLMPIPE_TOKEN",
        "LLMPIPE_MAX_CONCURRENT",
        "LLMPIPE_CWD",
        "LLMPIPE_MODEL",
        "LLMPIPE_TIMEOUT_SECS",
        "LLMPIPE_KEEP_SESSIONS_SECS",
        "LLMPIPE_CODEX_HOME",
        "LLMPIPE_AGY_PROJECT",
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
    use super::{exe, home, log_path, run};

    pub const NAME: &str = "launchd";
    pub const HINT: &str = "";
    const LABEL: &str = "dev.llmpipe.gateway";

    pub fn unit_path() -> String {
        format!("{}/Library/LaunchAgents/{LABEL}.plist", home())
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

    /// KeepAlive restarts on crash; RunAtLoad starts it now and at login.
    pub fn unit(env: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key><array><string>{exe}</string><string>serve</string></array>
  <key>EnvironmentVariables</key><dict>
{env}  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
            exe = xml(&exe()),
            log = xml(&log_path())
        )
    }

    fn domain() -> String {
        format!("gui/{}", unsafe { libc::getuid() })
    }
    fn target() -> String {
        format!("{}/{LABEL}", domain())
    }

    /// `launchctl print` is the only call that reports whether the job is
    /// loaded AND running; `list` conflates "absent" with "loaded but stopped".
    pub fn running() -> bool {
        run("launchctl", &["print", &target()]).is_ok()
    }

    /// `bootout` returns before launchd has actually released the label, so a
    /// following `bootstrap` fails with EIO. Wait for the domain to forget it.
    fn wait_gone() {
        for _ in 0..50 {
            if !running() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }

    /// (Re)load the unit file and start it: install is idempotent.
    pub fn register() -> Result<(), String> {
        let _ = run("launchctl", &["bootout", &target()]);
        wait_gone();
        run("launchctl", &["bootstrap", &domain(), &unit_path()])
    }
    pub fn unregister() {
        let _ = run("launchctl", &["bootout", &target()]);
        wait_gone();
    }
    /// `stop` boots the job out of the domain entirely (the only way to beat
    /// KeepAlive), so start must bootstrap it back rather than kickstart a job
    /// that is no longer loaded.
    pub fn start() -> Result<(), String> {
        run("launchctl", &["bootstrap", &domain(), &unit_path()])
    }
    pub fn stop() -> Result<(), String> {
        run("launchctl", &["bootout", &target()])?;
        wait_gone();
        Ok(())
    }
}

/// systemd: a user unit, driven with `systemctl --user`.
#[cfg(target_os = "linux")]
mod sys {
    use super::{exe, home, log_path, run};

    pub const NAME: &str = "systemd";
    pub const HINT: &str = "\nuser units stop at logout unless: loginctl enable-linger $USER";
    const UNIT: &str = "llmpipe";

    pub fn unit_path() -> String {
        format!("{}/.config/systemd/user/{UNIT}.service", home())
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

    /// Restart=always is KeepAlive; WantedBy=default.target is RunAtLoad.
    pub fn unit(env: &str) -> String {
        format!(
            "[Unit]\nDescription=llmpipe gateway\n\n[Service]\nExecStart={exe} serve\n{env}Restart=always\nRestartSec=1\nStandardOutput=append:{log}\nStandardError=append:{log}\n\n[Install]\nWantedBy=default.target\n",
            exe = exe(),
            log = log_path()
        )
    }

    fn ctl(args: &[&str]) -> Result<(), String> {
        let mut full = vec!["--user"];
        full.extend_from_slice(args);
        run("systemctl", &full)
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
        ctl(&["stop", UNIT])
    }
}

fn registered() -> bool {
    std::path::Path::new(&sys::unit_path()).exists()
}

pub fn install(port: u16) -> Result<(), String> {
    // The daemon's claude has no login of its own, so a unit without the token
    // registers a service that fails every request — and the supervisor keeps
    // it failing. Refuse instead. This also protects an existing token: install
    // rewrites the unit from the shell, so a re-install without the variable
    // would silently drop the only copy.
    if env_var(AUTH_TOKEN).is_none() {
        return Err(format!("{AUTH_TOKEN} not set — run `claude setup-token`, then `{AUTH_TOKEN}=<token> llmpipe install`"));
    }
    // The unit inherits this shell's PATH, so if `claude` is not findable now
    // the daemon would start, exit, and be restarted forever.
    run("claude", &["--version"]).map_err(|e| format!("`claude` not runnable: {e}"))?;
    let unit_path = sys::unit_path();
    if let Some(dir) = std::path::Path::new(&unit_path).parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::create_dir_all(format!("{}/.llmpipe", home())).map_err(|e| e.to_string())?;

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
        f.write_all(sys::unit(&env_block(port)).as_bytes()).map_err(|e| e.to_string())?;
        // create() leaves an existing file's mode alone.
        std::fs::set_permissions(&unit_path, std::os::unix::fs::PermissionsExt::from_mode(0o600)).map_err(|e| e.to_string())?;
    }

    sys::register()?;
    println!("registered with {} on port {port}\nunit: {unit_path}\nlog: {}{}", sys::NAME, log_path(), sys::HINT);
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

/// Guard against touching the user's personal `~/.codex` if `LLMPIPE_CODEX_HOME`
/// was pointed at it.
pub(crate) fn is_personal_codex_home(codex_home: &str, user_home: &str) -> bool {
    let expanded = expand_home(codex_home, user_home);
    let personal = std::path::Path::new(user_home).join(".codex");
    normalize_path(&expanded) == normalize_path(&personal)
}

/// True only when `path` resolves strictly inside `{user_home}/.llmpipe/`.
/// Prevents `uninstall` and `reset` from recursively deleting arbitrary custom
/// directories such as `$HOME`, `/tmp`, or `~/.codex`.
pub(crate) fn is_managed_llmpipe_dir(path: &str, user_home: &str) -> bool {
    let resolved = normalize_path(&expand_home(path, user_home));
    let root = normalize_path(&std::path::Path::new(user_home).join(".llmpipe"));
    resolved.starts_with(&root) && resolved != root
}

pub fn uninstall() -> Result<(), String> {
    sys::unregister();
    match std::fs::remove_file(sys::unit_path()) {
        Ok(_) => println!("unregistered from {}", sys::NAME),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => println!("not registered"),
        Err(e) => return Err(e.to_string()),
    }
    // Nothing here outlives the service: the CLI config dirs hold only the
    // daemon's transcripts and state, the log only helps diagnose a running
    // daemon. The log is removed rather than emptied — safe here, unlike in
    // `clean`, because the daemon holding the descriptor is already gone. Say
    // what went, so it is not a silent deletion, and only what actually went.
    let h = home();
    let dir = crate::session::config_dir();
    if std::fs::remove_dir_all(&dir).is_ok() {
        println!("removed {dir}");
    }
    let codex_home = crate::codex::home();
    if is_managed_llmpipe_dir(&codex_home, &h) {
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
        println!("left custom codex home {codex_home} intact (outside ~/.llmpipe/)");
    }
    let framing = format!("{h}/.llmpipe/codex-framing.md");
    if std::fs::remove_file(&framing).is_ok() {
        println!("removed {framing}");
    }
    let cwd = format!("{h}/.llmpipe/cwd");
    if std::fs::remove_dir_all(&cwd).is_ok() {
        println!("removed {cwd}");
    }
    let agy_agent = format!("{h}/.gemini/config/agents/llmpipe.md");
    if std::fs::remove_file(&agy_agent).is_ok() {
        println!("removed {agy_agent}");
    }
    let (bytes, _) = log_size();
    if std::fs::remove_file(log_path()).is_ok() {
        println!("removed the log ({})", human(bytes));
    }
    let root = format!("{h}/.llmpipe");
    if std::fs::remove_dir(&root).is_ok() {
        println!("removed {root}");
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
    if !unit_has(AUTH_TOKEN) {
        return Err(format!("the service file has no {AUTH_TOKEN}; run `llmpipe install` again with it"));
    }
    if sys::running() {
        println!("already running");
        return Ok(());
    }
    sys::start()?;
    println!("started");
    Ok(())
}

pub fn stop() -> Result<(), String> {
    if !sys::running() {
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
pub fn truncate_log() -> Result<u64, String> {
    let path = log_path();
    let Ok(meta) = std::fs::metadata(&path) else { return Ok(0) };
    let before = meta.len();
    std::fs::write(&path, "").map_err(|e| e.to_string())?;
    Ok(before)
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
    let was_running = sys::running();
    if was_running {
        sys::stop()?;
    }
    let h = home();
    let mut errors: Vec<String> = Vec::new();

    let claude_projects = std::path::Path::new(&crate::session::config_dir()).join("projects");
    match clear_dir(&claude_projects) {
        Ok(true) => println!("cleared {}", claude_projects.display()),
        Ok(false) => {}
        Err(e) => errors.push(e),
    }

    let codex_home = crate::codex::home();
    if is_managed_llmpipe_dir(&codex_home, &h) {
        let codex_sessions = std::path::Path::new(&codex_home).join("sessions");
        match clear_dir(&codex_sessions) {
            Ok(true) => println!("cleared {}", codex_sessions.display()),
            Ok(false) => {}
            Err(e) => errors.push(e),
        }
    } else {
        println!("skipped {codex_home}/sessions (outside ~/.llmpipe/)");
    }

    let cwd = std::path::PathBuf::from(format!("{h}/.llmpipe/cwd"));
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

    match truncate_log() {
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

/// `llmpipe clean` — reclaim what the daemon leaves behind, without touching
/// sessions that could still be resumed.
pub fn clean(cwd: &str) -> Result<(), String> {
    let freed = truncate_log()?;
    let swept = crate::session::sweep(cwd, std::time::Duration::from_secs(24 * 3600));
    println!("log: freed {} KB", freed / 1024);
    println!("sessions: swept {swept} cold transcripts (kept anything from the last 24h)");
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
    std::fs::read_to_string(sys::unit_path()).is_ok_and(|u| sys::has_key(&u, k))
}

/// How the spawned CLI authenticates. It runs under its own config dir with no
/// login, so the static token is the only source — from the unit file for the
/// daemon, from this process's environment for a foreground `serve`. Reported,
/// not verified: llmpipe never uses the value, and a revoked or expired token
/// looks the same here until a request fails.
pub fn auth_status(daemon: bool) -> String {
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
        assert!(is_managed_llmpipe_dir("/Users/example/.llmpipe/codex", user_home));
        assert!(is_managed_llmpipe_dir("~/.llmpipe/codex", user_home));
        assert!(is_managed_llmpipe_dir("/Users/example/.llmpipe/custom/codex", user_home));
        assert!(!is_managed_llmpipe_dir("/Users/example/.llmpipe", user_home));
        assert!(!is_managed_llmpipe_dir("/Users/example/.llmpipe/../.codex", user_home));
        assert!(!is_managed_llmpipe_dir("/Users/example", user_home));
        assert!(!is_managed_llmpipe_dir("~", user_home));
        assert!(!is_managed_llmpipe_dir("/tmp", user_home));
        assert!(!is_managed_llmpipe_dir("/Users/example/.codex", user_home));
        assert!(!is_managed_llmpipe_dir("~/.codex", user_home));
        assert!(!is_managed_llmpipe_dir("/Users/example/.llmpipe-other/codex", user_home));
    }
}
