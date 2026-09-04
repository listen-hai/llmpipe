//! launchd subcommands. launchd already supervises, restarts and logs; this is
//! a plist writer plus `launchctl` calls, not a process manager.

use std::process::Command;

const LABEL: &str = "dev.llmpipe.gateway";

fn home() -> String {
    std::env::var("HOME").expect("HOME")
}
fn plist_path() -> String {
    format!("{}/Library/LaunchAgents/{LABEL}.plist", home())
}
fn log_path() -> String {
    format!("{}/.llmpipe/llmpipe.log", home())
}
/// launchd needs the absolute path of the binary it should run.
fn exe() -> String {
    std::env::current_exe().expect("current_exe").to_string_lossy().into_owned()
}

/// `launchctl print` is the only call that reports whether the job is loaded
/// AND running; `list` conflates "absent" with "loaded but stopped".
fn running() -> bool {
    Command::new("launchctl")
        .args(["print", &format!("gui/{}/{LABEL}", unsafe { libc::getuid() })])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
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

fn launchctl(args: &[&str]) -> Result<(), String> {
    let out = Command::new("launchctl").args(args).output().map_err(|e| e.to_string())?;
    if out.status.success() {
        return Ok(());
    }
    Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
}

const AUTH_TOKEN: &str = "CLAUDE_CODE_OAUTH_TOKEN";

/// An exported-but-empty variable is as good as unset: it would be written to
/// the plist and reported as a token while the CLI treats it as nothing.
fn env_var(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.is_empty())
}

/// One spelling of the plist key, shared by the writer and the reader below.
fn plist_key(k: &str) -> String {
    format!("<key>{k}</key>")
}

/// launchd starts with a bare environment, so anything the daemon needs has to
/// be written into the plist. Carrying the caller's settings over means
/// `LLMPIPE_TOKEN=x llmpipe install` installs an authenticated service rather
/// than silently dropping the token. `CLAUDE_CODE_OAUTH_TOKEN` rides along the
/// same way: the spawned CLI inherits it and authenticates with that static
/// token instead of the user's keychain login.
fn env_block(port: u16) -> String {
    let mut out = format!("    {}<string>{port}</string>\n", plist_key("LLMPIPE_PORT"));
    for k in [
        "LLMPIPE_TOKEN",
        "LLMPIPE_MAX_CONCURRENT",
        "LLMPIPE_CWD",
        "LLMPIPE_MODEL",
        "LLMPIPE_TIMEOUT_SECS",
        AUTH_TOKEN,
    ] {
        if let Some(v) = env_var(k) {
            out.push_str(&format!("    {}<string>{}</string>\n", plist_key(k), xml(&v)));
        }
    }
    out
}

/// Keep the installing shell's PATH: a `claude` installed by nvm, volta or a
/// custom prefix is not on any fixed list, and without it the daemon exits at
/// startup and KeepAlive restarts it forever.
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

/// Paths and tokens are interpolated into the plist, so they must be escaped.
fn xml(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

pub fn install(port: u16) -> Result<(), String> {
    // The daemon's claude has no login of its own, so a plist without the token
    // registers a service that fails every request — and KeepAlive keeps it
    // failing. Refuse instead. This also protects an existing token: install
    // rewrites the plist from the shell, so a re-install without the variable
    // would silently drop the only copy.
    if env_var(AUTH_TOKEN).is_none() {
        return Err(format!("{AUTH_TOKEN} not set — run `claude setup-token`, then `{AUTH_TOKEN}=<token> llmpipe install`"));
    }
    std::fs::create_dir_all(format!("{}/Library/LaunchAgents", home())).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(format!("{}/.llmpipe", home())).map_err(|e| e.to_string())?;

    // KeepAlive restarts on crash; RunAtLoad starts it now and at login.
    let plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>ProgramArguments</key><array><string>{exe}</string><string>serve</string></array>
  <key>EnvironmentVariables</key><dict>
{env}    <key>PATH</key><string>{path}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
        exe = xml(&exe()),
        env = env_block(port),
        path = xml(&inherited_path()),
        log = xml(&log_path())
    );
    std::fs::write(plist_path(), plist).map_err(|e| e.to_string())?;

    // Replace any previous registration so install is idempotent.
    let _ = launchctl(&["bootout", &format!("gui/{}/{LABEL}", unsafe { libc::getuid() })]);
    wait_gone();
    launchctl(&["bootstrap", &format!("gui/{}", unsafe { libc::getuid() }), &plist_path()])?;
    println!("registered {LABEL} on port {port}\nlog: {}", log_path());
    Ok(())
}

pub fn uninstall() -> Result<(), String> {
    let _ = launchctl(&["bootout", &format!("gui/{}/{LABEL}", unsafe { libc::getuid() })]);
    wait_gone();
    match std::fs::remove_file(plist_path()) {
        Ok(_) => println!("unregistered {LABEL}"),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => println!("not registered"),
        Err(e) => return Err(e.to_string()),
    }
    // Nothing here outlives the service: the CLI's config dir holds only the
    // daemon's transcripts and state, the log only helps diagnose a running
    // daemon. The log is removed rather than emptied — safe here, unlike in
    // `clean`, because bootout above already reaped the daemon holding the
    // descriptor. Say what went, so it is not a silent deletion, and only what
    // actually went.
    let dir = crate::session::config_dir();
    if std::fs::remove_dir_all(&dir).is_ok() {
        println!("removed {dir}");
    }
    let (bytes, _) = log_size();
    if std::fs::remove_file(log_path()).is_ok() {
        println!("removed the log ({})", human(bytes));
    }
    Ok(())
}

pub fn start() -> Result<(), String> {
    if !std::path::Path::new(&plist_path()).exists() {
        return Err("not registered — run `llmpipe install` first".into());
    }
    let uid = unsafe { libc::getuid() };
    // `stop` boots the job out of the domain entirely (the only way to beat
    // KeepAlive), so start must bootstrap it back rather than kickstart a job
    // that is no longer loaded.
    if !running() {
        launchctl(&["bootstrap", &format!("gui/{uid}"), &plist_path()])?;
    } else {
        launchctl(&["kickstart", &format!("gui/{uid}/{LABEL}")])?;
    }
    println!("started");
    Ok(())
}

pub fn stop() -> Result<(), String> {
    // KeepAlive would immediately restart a plain `kill`, so bootout the job and
    // leave the plist in place for `start` to bootstrap again.
    let uid = unsafe { libc::getuid() };
    if !running() {
        println!("already stopped");
        return Ok(());
    }
    launchctl(&["bootout", &format!("gui/{uid}/{LABEL}")])?;
    wait_gone();
    println!("stopped");
    Ok(())
}

/// Empty the log in place. Deleting it looks equivalent and is not: launchd
/// holds an open descriptor, so after an unlink the daemon writes into an inode
/// with no name and every later line is lost — verified, the file never comes
/// back and the writes vanish silently. Writing an empty file keeps the
/// descriptor valid.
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
    let reg = std::path::Path::new(&plist_path()).exists();
    let (bytes, lines) = log_size();
    println!("registered: {reg}");
    println!("running:    {}", running());
    println!("port:       {port}");
    println!("log:        {} ({}, {lines} lines)", log_path(), human(bytes));
    let (n, size) = crate::session::disk_use(cwd);
    println!("sessions:   {n} transcripts ({})", human(size));
    println!("auth:       {}", auth_status(true));
}

/// How the spawned CLI authenticates. It runs under its own config dir with no
/// login, so the static token is the only source — from the plist for the
/// daemon, from this process's environment for a foreground `serve`. Reported,
/// not verified: llmpipe never uses the value, and a revoked or expired token
/// looks the same here until a request fails.
pub fn auth_status(daemon: bool) -> String {
    let present = if daemon {
        std::fs::read_to_string(plist_path()).is_ok_and(|p| p.contains(&plist_key(AUTH_TOKEN)))
    } else {
        env_var(AUTH_TOKEN).is_some()
    };
    if present {
        format!("static token ({AUTH_TOKEN}{})", if daemon { " in plist" } else { "" })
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

    /// Emptying must keep the same inode: launchd writes through an open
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
