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

/// launchd starts with a bare environment, so anything the daemon needs has to
/// be written into the plist. Carrying the caller's settings over means
/// `LLMPIPE_TOKEN=x llmpipe install` installs an authenticated service rather
/// than silently dropping the token.
fn env_block(port: u16) -> String {
    let mut out = format!("    <key>LLMPIPE_PORT</key><string>{port}</string>\n");
    for k in [
        "LLMPIPE_TOKEN",
        "LLMPIPE_MAX_CONCURRENT",
        "LLMPIPE_CWD",
        "LLMPIPE_MODEL",
        "LLMPIPE_TIMEOUT_SECS",
    ] {
        if let Ok(v) = std::env::var(k) {
            out.push_str(&format!("    <key>{k}</key><string>{}</string>\n", xml(&v)));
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

pub fn status(port: u16) {
    let reg = std::path::Path::new(&plist_path()).exists();
    println!("registered: {reg}");
    println!("running:    {}", running());
    println!("port:       {port}");
    println!("log:        {}", log_path());
}
