//! Content-addressed session ids, so a resumed conversation costs a cache read
//! instead of a full rewrite.
//!
//! The whole `messages[]` is one cache block with its breakpoint at the end, so
//! a growing history rewrites the entire prefix every turn (measured: 4 turns
//! $0.392 stateless vs $0.034 resumed). Resuming fixes that, but two processes
//! resuming one session id interleave into a single transcript and the CLI
//! injects a synthetic "Continue from where you left off." turn — silently, exit
//! code 0 both times. `--fork-session` avoids it: each fork gets its own id and
//! still reads the parent's cache.
//!
//! `--session-id` is honored when forking, so the id can BE the prefix hash.
//! That makes the map content-addressed: no table to write back, no
//! read-modify-write race, and a replayed request is idempotent.

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;

/// How far back to look for a resumable prefix. A client that edits history
/// deeper than this replays in full, which is slower but always correct.
const MAX_LOOKBACK: usize = 8;

pub enum Plan {
    /// No usable parent: replay everything into a new session under `sid`.
    Fresh { sid: String, prompt: String },
    /// Fork `parent` into `sid` and send only the messages it hasn't seen.
    Fork { parent: String, sid: String, delta: String },
}

impl Plan {
    /// The id this run will write to, which must not already exist.
    fn sid(&self) -> &str {
        match self {
            Plan::Fresh { sid, .. } | Plan::Fork { sid, .. } => sid,
        }
    }
}

/// Cosmetic differences that would otherwise make every request a miss.
/// A client that stamps the current time or a fresh request id into its system
/// prompt has a different prefix every turn; mask those before hashing.
fn normalize(s: &str) -> String {
    let b: Vec<char> = s.replace("\r\n", "\n").chars().collect();
    let mut out = String::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if let Some(n) = uuid_len(&b[i..]) {
            out.push_str("<uuid>");
            i += n;
        } else if let Some(n) = ts_len(&b[i..]) {
            out.push_str("<ts>");
            i += n;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    out
}

fn hexes(c: &[char], n: usize) -> bool {
    c.len() >= n && c[..n].iter().all(|x| x.is_ascii_hexdigit())
}

/// 8-4-4-4-12 hex with dashes.
fn uuid_len(c: &[char]) -> Option<usize> {
    let groups = [8usize, 4, 4, 4, 12];
    let mut i = 0;
    for (g, len) in groups.iter().enumerate() {
        if g > 0 {
            if c.get(i) != Some(&'-') {
                return None;
            }
            i += 1;
        }
        if !hexes(&c[i..], *len) {
            return None;
        }
        i += len;
    }
    Some(i)
}

/// `YYYY-MM-DD` plus an optional `THH:MM[:SS[.frac]][Z|±HH:MM]` tail.
/// `Z`, or `+HH:MM` / `-HH:MM`.
fn offset_len(c: &[char]) -> usize {
    let digits = |c: &[char], n: usize| c.len() >= n && c[..n].iter().all(char::is_ascii_digit);
    if c.first() == Some(&'Z') {
        return 1;
    }
    if matches!(c.first(), Some('+') | Some('-')) && digits(&c[1..], 2) && c.get(3) == Some(&':') && digits(&c[4..], 2) {
        return 6;
    }
    0
}

fn ts_len(c: &[char]) -> Option<usize> {
    let digits = |c: &[char], n: usize| c.len() >= n && c[..n].iter().all(char::is_ascii_digit);
    if !(digits(c, 4) && c.get(4) == Some(&'-') && digits(&c[5..], 2) && c.get(7) == Some(&'-') && digits(&c[8..], 2)) {
        return None;
    }
    let mut i = 10;
    // Each field is checked before it is consumed: skipping over the minutes
    // without verifying them swallows whatever follows the colon.
    if c.get(i) == Some(&'T') && digits(&c[i + 1..], 2) && c.get(i + 3) == Some(&':') && digits(&c[i + 4..], 2) {
        i += 6; // THH:MM
        if c.get(i) == Some(&':') && digits(&c[i + 1..], 2) {
            i += 3;
            // Python's isoformat() emits microseconds, which differ on every
            // call — the whole point of masking.
            if c.get(i) == Some(&'.') {
                let mut j = i + 1;
                while j < c.len() && c[j].is_ascii_digit() {
                    j += 1;
                }
                if j > i + 1 {
                    i = j;
                }
            }
        }
        i += offset_len(&c[i..]);
    }
    Some(i)
}

/// A conversation state is identified by everything that shaped it: the
/// messages so far, the tools on offer, and the model (each model caches
/// separately). Rendered as a UUID because that is what `--session-id` takes.
fn fingerprint(messages: &[Value], tools: &[Value], model: &str) -> String {
    let mut h = Sha256::new();
    h.update(model.as_bytes());
    h.update([0]);
    h.update(normalize(&serde_json::to_string(tools).unwrap_or_default()).as_bytes());
    for m in messages {
        h.update([0]);
        let raw = serde_json::to_string(m).unwrap_or_default();
        // Masking is for a client that stamps the current time or a request id
        // into its framing, where the churn is noise. Applied to user content or
        // tool results it erases real differences: two questions about different
        // dates, or two records with different ids, would collapse onto one
        // session and the second would resume the first one's conversation.
        let is_framing = matches!(
            m.get("role").and_then(Value::as_str),
            Some("system") | Some("developer")
        );
        h.update(if is_framing { normalize(&raw) } else { raw }.as_bytes());
    }
    let d = h.finalize();
    let x = |a: usize, b: usize| -> String { d[a..b].iter().map(|v| format!("{v:02x}")).collect() };
    format!("{}-{}-{}-{}-{}", x(0, 4), x(4, 6), x(6, 8), x(8, 10), x(10, 16))
}

/// The CLI's config dir for every process llmpipe spawns, passed as
/// `CLAUDE_CONFIG_DIR`. Everything the CLI keeps — transcripts, `.claude.json`,
/// sessions — lands here instead of in the user's `~/.claude`, and it never
/// reads the user's login: the CLI keys its keychain lookup to this path, and
/// nothing has logged in under it. So the daemon never touches the user's
/// OAuth refresh chain (a single-use refresh token spent by one process logs
/// the other out), and `uninstall` can remove the whole directory. The CLI
/// creates it on first run.
pub fn config_dir() -> String {
    format!("{}/.llmpipe/claude", std::env::var("HOME").unwrap_or_default())
}

/// Claude Code stores transcripts at
/// `<config dir>/projects/<cwd with every non-alphanumeric replaced by '-'>/<sid>.jsonl`.
/// The filesystem is the index: no in-memory table, and warm sessions survive a
/// restart.
fn project_dir(cwd: &str) -> std::path::PathBuf {
    let slug: String = cwd
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    Path::new(&config_dir()).join("projects").join(slug)
}

fn transcript(cwd: &str, sid: &str) -> std::path::PathBuf {
    project_dir(cwd).join(format!("{sid}.jsonl"))
}

/// Transcripts are the session index, so they cannot be deleted freely — but a
/// cold one is dead weight: past the cache TTL nothing will resume it, and its
/// prefix would be rewritten from scratch anyway. Sweeping them keeps the
/// directory bounded without ever removing a session still worth resuming.
///
/// Claude Code's own `cleanupPeriodDays` is 30 days, far past the point where a
/// transcript can still earn a cache hit.
pub fn sweep(cwd: &str, older_than: std::time::Duration) -> usize {
    let Ok(entries) = std::fs::read_dir(project_dir(cwd)) else { return 0 };
    let now = std::time::SystemTime::now();
    let mut removed = 0;
    for e in entries.flatten() {
        let cold = e
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .is_some_and(|age| age > older_than);
        if cold && e.path().extension().is_some_and(|x| x == "jsonl") && std::fs::remove_file(e.path()).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Count and total size of this cwd's transcripts, for `status`.
pub fn disk_use(cwd: &str) -> (usize, u64) {
    let Ok(entries) = std::fs::read_dir(project_dir(cwd)) else { return (0, 0) };
    entries
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "jsonl"))
        .filter_map(|e| e.metadata().ok().map(|m| m.len()))
        .fold((0, 0), |(n, sum), len| (n + 1, sum + len))
}

fn exists(cwd: &str, sid: &str) -> bool {
    transcript(cwd, sid).exists()
}

pub fn plan(messages: &[Value], tools: &[Value], model: &str, cwd: &str) -> Plan {
    let sid = fingerprint(messages, tools, model);

    // Walk back from the newest message looking for a prefix we have already
    // served. Longest match first: it sends the least and reads the most cache.
    // The lower bound is 1: forking off the empty-prefix session would put every
    // single-message request downstream of whatever the first such request said.
    let lo = messages.len().saturating_sub(MAX_LOOKBACK).max(1);
    for k in (lo..messages.len()).rev() {
        let parent = fingerprint(&messages[..k], tools, model);
        if !exists(cwd, &parent) {
            continue;
        }
        let delta = crate::transcript::render(&messages[k..]);
        // A match that produces no delta would resume and send nothing — the
        // model answers with the user's actual input missing, and it looks like
        // a normal 200. Treat it as a miss instead.
        if delta.trim().is_empty() {
            continue;
        }
        return Plan::Fork { parent, sid, delta };
    }

    Plan::Fresh { sid, prompt: crate::transcript::build(messages, tools) }
}

/// The CLI refuses `--session-id` when that transcript already exists — and it
/// says so on stderr while exiting 0 with no `result` line, which reads as an
/// empty success. A replayed request (an SDK retry, a client reconnect, two
/// callers with the same opening) hits this, so the writing id gets a suffix
/// until it is free. The parent being resumed is unaffected, so the cache still
/// hits; only the new transcript's name changes.
pub fn plan_free(messages: &[Value], tools: &[Value], model: &str, cwd: &str) -> Plan {
    let mut p = plan(messages, tools, model, cwd);
    if !exists(cwd, p.sid()) {
        return p;
    }
    let base = p.sid().to_string();
    for n in 1..=u16::MAX {
        // Vary the last group, keeping the shape --session-id requires.
        let cand = format!("{}{:04x}", &base[..base.len() - 4], n);
        if !exists(cwd, &cand) {
            match &mut p {
                Plan::Fresh { sid, .. } | Plan::Fork { sid, .. } => *sid = cand,
            }
            return p;
        }
    }
    p
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn msgs(n: usize) -> Vec<Value> {
        (0..n).map(|i| json!({"role": "user", "content": format!("m{i}")})).collect()
    }

    #[test]
    fn fingerprint_is_stable_and_uuid_shaped() {
        let a = fingerprint(&msgs(3), &[], "sonnet");
        assert_eq!(a, fingerprint(&msgs(3), &[], "sonnet"));
        let parts: Vec<_> = a.split('-').map(str::len).collect();
        assert_eq!(parts, vec![8, 4, 4, 4, 12]);
    }

    #[test]
    fn model_and_tools_partition_the_space() {
        let m = msgs(2);
        assert_ne!(fingerprint(&m, &[], "sonnet"), fingerprint(&m, &[], "haiku"));
        assert_ne!(fingerprint(&m, &[], "sonnet"), fingerprint(&m, &[json!({"n": 1})], "sonnet"));
    }

    /// H1: masking every role means two different user questions collapse to
    /// one session, and the second one resumes the first one's conversation.
    #[test]
    fn different_user_questions_must_not_collide() {
        let a = json!({"role": "user", "content": "what happened on 2024-01-15?"});
        let b = json!({"role": "user", "content": "what happened on 2024-02-20?"});
        assert_ne!(fingerprint(&[a], &[], "sonnet"), fingerprint(&[b], &[], "sonnet"));

        let c = json!({"role": "tool", "tool_call_id": "c1", "content": "record 7fd6ba36-e114-4108-af48-a1de9ba08b18"});
        let d = json!({"role": "tool", "tool_call_id": "c1", "content": "record 966b855d-fee2-4bd9-9f38-83d9a28208e9"});
        assert_ne!(fingerprint(&[c], &[], "sonnet"), fingerprint(&[d], &[], "sonnet"));
    }

    /// A client that stamps the time into its system prompt would otherwise miss
    /// its own session on every single turn.
    #[test]
    fn timestamps_and_uuids_do_not_break_the_match() {
        let a = json!({"role": "system", "content": "now 2026-09-02T20:41:57 req 7fd6ba36-e114-4108-af48-a1de9ba08b18"});
        let b = json!({"role": "system", "content": "now 2026-09-03T11:02:04 req 966b855d-fee2-4bd9-9f38-83d9a28208e9"});
        assert_eq!(fingerprint(&[a], &[], "sonnet"), fingerprint(&[b], &[], "sonnet"));
    }

    #[test]
    fn normalize_leaves_ordinary_text_alone() {
        assert_eq!(normalize("hello world 123"), "hello world 123");
        assert_eq!(normalize("a\r\nb"), "a\nb");
    }

    #[test]
    fn no_parent_on_disk_means_full_replay() {
        match plan(&msgs(3), &[], "sonnet", "/nonexistent-llmpipe-test") {
            Plan::Fresh { prompt, .. } => assert!(prompt.contains("m0") && prompt.contains("m2")),
            Plan::Fork { .. } => panic!("forked off a session that does not exist"),
        }
    }
}

#[cfg(test)]
mod probe {
    use super::*;
    use serde_json::json;

    /// Hand-rolled scanners index into a char slice; hostile input must not panic.
    #[test]
    fn normalize_survives_hostile_input() {
        for s in [
            "", "-", "----", "2026", "2026-", "2026-09", "2026-09-0", "2026-09-02T",
            "2026-09-02T1", "2026-09-02T12:", "2026-09-02T12:00:", "2026-09-02T12:00:0",
            "abcdefgh-", "abcdefgh-1234-", "abcdefgh-1234-5678-9abc-",
            "abcdefgh-1234-5678-9abc-de", "日本語テキスト", "🎉🎉🎉",
            "2026-09-02T12:00:00日本", "7fd6ba36-e114-4108-af48-a1de9ba08b1",
            "\u{0}\u{1}\u{2}", "\r\n\r\n",
        ] {
            let _ = normalize(s);
        }
        // long multibyte tail right at a scanner boundary
        let _ = normalize(&format!("{}日", "2026-09-02T12:00:0"));
        let _ = normalize(&"7fd6ba36-e114-4108-af48-a1de9ba08b18".repeat(50));
    }

    #[test]
    fn different_splits_do_not_collide() {
        let a = vec![json!({"role":"user","content":"ab"}), json!({"role":"user","content":"c"})];
        let b = vec![json!({"role":"user","content":"a"}), json!({"role":"user","content":"bc"})];
        assert_ne!(fingerprint(&a, &[], "m"), fingerprint(&b, &[], "m"));
    }

    #[test]
    fn prefix_is_not_the_same_as_the_whole() {
        let m = vec![json!({"role":"user","content":"x"}), json!({"role":"user","content":"y"})];
        assert_ne!(fingerprint(&m[..1], &[], "m"), fingerprint(&m, &[], "m"));
    }

    #[test]
    fn partial_timestamp_is_left_intact() {
        // must not swallow following characters
        assert_eq!(normalize("2026-09-02T12:00"), "<ts>");
        assert_eq!(normalize("on 2026-09-02 ok"), "on <ts> ok");
    }
}

#[cfg(test)]
mod collision {
    use super::*;
    use serde_json::json;

    /// The CLI refuses a --session-id whose transcript exists, on stderr, exiting
    /// 0 with no result line — which the gateway would otherwise serve as an
    /// empty 200. A replayed request must therefore get a free id.
    #[test]
    fn replayed_request_gets_a_free_id() {
        let dir = std::env::temp_dir().join(format!("llmpipe-collide-{}", std::process::id()));
        let msgs = vec![json!({"role": "user", "content": "hello"})];
        let taken = plan(&msgs, &[], "sonnet", dir.to_str().unwrap());
        let sid = match &taken {
            Plan::Fresh { sid, .. } | Plan::Fork { sid, .. } => sid.clone(),
        };

        // Materialize the transcript the first run would have written.
        let f = transcript(dir.to_str().unwrap(), &sid);
        let pdir = project_dir(dir.to_str().unwrap());
        std::fs::create_dir_all(&pdir).unwrap();
        std::fs::write(&f, "{}").unwrap();

        let second = plan_free(&msgs, &[], "sonnet", dir.to_str().unwrap());
        let sid2 = match &second {
            Plan::Fresh { sid, .. } | Plan::Fork { sid, .. } => sid.clone(),
        };

        std::fs::remove_file(&f).ok();
        std::fs::remove_dir(&pdir).ok();

        assert_ne!(sid, sid2, "replay reused a taken session id");
        assert_eq!(sid2.split('-').map(str::len).collect::<Vec<_>>(), vec![8, 4, 4, 4, 12]);
    }

    /// Forking off the empty-prefix session would put every single-message
    /// request downstream of whatever the first such request happened to say.
    #[test]
    fn lookback_never_reaches_the_empty_prefix() {
        let empty = fingerprint(&[], &[], "sonnet");
        let msgs = vec![json!({"role": "user", "content": "solo"})];
        match plan(&msgs, &[], "sonnet", "/nonexistent-llmpipe-test") {
            Plan::Fresh { .. } => {}
            Plan::Fork { parent, .. } => assert_ne!(parent, empty),
        }
    }
}

#[cfg(test)]
mod ts {
    use super::*;

    /// Advancing past a field without checking it eats whatever follows.
    #[test]
    fn malformed_minutes_are_not_swallowed() {
        assert_eq!(normalize("2026-09-02T12:zz rest"), "<ts>T12:zz rest");
        assert_eq!(normalize("2026-09-02T12:"), "<ts>T12:");
    }

    #[test]
    fn fractional_seconds_and_offsets_are_masked() {
        for s in [
            "2026-09-02T12:00:00.123456+00:00",
            "2026-09-02T12:00:00.123Z",
            "2026-09-02T12:00:00Z",
            "2026-09-02T12:00:00-07:00",
            "2026-09-02T12:00:00",
            "2026-09-02T12:00",
            "2026-09-02",
        ] {
            assert_eq!(normalize(s), "<ts>", "{s}");
        }
    }

    #[test]
    fn a_masked_timestamp_does_not_eat_the_next_word() {
        assert_eq!(normalize("at 2026-09-02T12:00:00.5Z ok"), "at <ts> ok");
    }
}

#[cfg(test)]
mod layout {
    use super::*;

    /// The CLI decides this layout, not us. If it drifts, every lookup misses
    /// silently and each request replays in full — so pin the literal shape.
    #[test]
    fn transcript_path_matches_the_cli_layout() {
        let p = transcript("/Users/x/.llmpipe/cwd", "abc");
        assert!(
            p.ends_with(".llmpipe/claude/projects/-Users-x--llmpipe-cwd/abc.jsonl"),
            "{}",
            p.display()
        );
    }
}

#[cfg(test)]
mod sweeping {
    use super::*;

    /// A sweep that removed a warm transcript would silently turn every
    /// following turn into a full replay.
    #[test]
    fn sweeps_only_the_cold() {
        let dir = std::env::temp_dir().join(format!("llmpipe-sweep-{}", std::process::id()));
        let cwd = dir.to_str().unwrap();
        let pdir = project_dir(cwd);
        std::fs::create_dir_all(&pdir).unwrap();

        let warm = pdir.join("warm.jsonl");
        let cold = pdir.join("cold.jsonl");
        let other = pdir.join("keep.txt");
        for f in [&warm, &cold, &other] {
            std::fs::write(f, "{}").unwrap();
        }
        // Backdate the cold one an hour.
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        filetime::set_file_mtime(&cold, filetime::FileTime::from_system_time(old)).unwrap();

        let n = sweep(cwd, std::time::Duration::from_secs(600));

        let (w, c, o) = (warm.exists(), cold.exists(), other.exists());
        std::fs::remove_dir_all(&pdir).ok();

        assert_eq!(n, 1, "swept the wrong number");
        assert!(w, "removed a warm transcript");
        assert!(!c, "kept a cold transcript");
        assert!(o, "removed a non-transcript file");
    }
}
