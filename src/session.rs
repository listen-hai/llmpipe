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
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

/// How far back to look for a resumable prefix. A client that edits history
/// deeper than this replays in full, which is slower but always correct.
const MAX_LOOKBACK: usize = 8;

/// Upper bound on in-memory prefix-to-thread mappings per backend.
const MAX_CACHED_THREADS: usize = 1024;

pub enum Plan {
    /// No usable parent: replay everything into a new session under `sid`.
    Fresh { sid: String, prompt: String },
    /// Fork `parent` into `sid` and send only the messages it hasn't seen.
    Fork { parent: String, sid: String, delta: String, from: usize },
}

impl Plan {
    /// The id this run will write to, which must not already exist.
    fn sid(&self) -> &str {
        match self {
            Plan::Fresh { sid, .. } | Plan::Fork { sid, .. } => sid,
        }
    }

    /// First message index included in this run's prompt/delta.
    pub fn start_idx(&self) -> usize {
        match self {
            Plan::Fresh { .. } => 0,
            Plan::Fork { from, .. } => *from,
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

fn canonical_message(m: &Value) -> std::borrow::Cow<'_, Value> {
    if m.get("role").and_then(Value::as_str) == Some("assistant") {
        if let (Some(obj), Some(calls)) = (m.as_object(), m.get("tool_calls").and_then(Value::as_array)) {
            let mut norm = obj.clone();
            if norm.get("content").is_some_and(Value::is_null) {
                norm.remove("content");
            }
            let norm_calls: Vec<Value> = calls
                .iter()
                .map(|tc| {
                    serde_json::json!({
                        "id": tc.get("id").cloned().unwrap_or(Value::Null),
                        "function": {
                            "name": tc.pointer("/function/name").cloned().unwrap_or(Value::Null),
                            "arguments": tc.pointer("/function/arguments").cloned().unwrap_or(Value::Null),
                        },
                    })
                })
                .collect();
            norm.insert("tool_calls".into(), Value::Array(norm_calls));
            return std::borrow::Cow::Owned(Value::Object(norm));
        }
    }
    std::borrow::Cow::Borrowed(m)
}

fn update_message(h: &mut Sha256, m: &Value) {
    h.update([0]);
    let canon = canonical_message(m);
    let raw = serde_json::to_string(canon.as_ref()).unwrap_or_default();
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

fn fingerprint_state(messages: &[Value], tools: &[Value], model: &str) -> Sha256 {
    let mut h = Sha256::new();
    h.update(model.as_bytes());
    h.update([0]);
    h.update(normalize(&serde_json::to_string(tools).unwrap_or_default()).as_bytes());
    for m in messages {
        update_message(&mut h, m);
    }
    h
}

fn finalize_fp(h: Sha256) -> String {
    let d = h.finalize();
    let x = |a: usize, b: usize| -> String { d[a..b].iter().map(|v| format!("{v:02x}")).collect() };
    format!("{}-{}-{}-{}-{}", x(0, 4), x(4, 6), x(6, 8), x(8, 10), x(10, 16))
}

fn finalize_completed_fp(mut h: Sha256) -> String {
    // Domain-separate completed turns from raw request fingerprints so an
    // uncommitted transcript can never collide with a committed resume alias.
    h.update([1]);
    finalize_fp(h)
}

/// A conversation state is identified by everything that shaped it: the
/// messages so far, the tools on offer, and the model (each model caches
/// separately). Rendered as a UUID because that is what `--session-id` takes.
fn fingerprint(messages: &[Value], tools: &[Value], model: &str) -> String {
    finalize_fp(fingerprint_state(messages, tools, model))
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
    format!("{}/claude", crate::service::effective_data_dir())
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

/// Recursively remove `.jsonl` files under `root` older than `older_than`.
pub fn sweep_dir(root: &Path, older_than: std::time::Duration) -> usize {
    let Ok(entries) = std::fs::read_dir(root) else { return 0 };
    let now = std::time::SystemTime::now();
    let mut removed = 0;
    for e in entries.flatten() {
        let Ok(ft) = e.file_type() else { continue };
        let path = e.path();
        if ft.is_dir() {
            removed += sweep_dir(&path, older_than);
        } else if ft.is_file() && path.extension().is_some_and(|x| x == "jsonl") {
            let cold = e
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| now.duration_since(t).ok())
                .is_some_and(|age| age > older_than);
            if cold && std::fs::remove_file(&path).is_ok() {
                removed += 1;
            }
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

#[derive(Default)]
struct ClaudeCompletedCache {
    next_seq: u64,
    entries: HashMap<String, (u64, String)>,
}

impl ClaudeCompletedCache {
    fn get(&self, fp: &str) -> Option<String> {
        self.entries.get(fp).map(|(_, sid)| sid.clone())
    }

    #[cfg(test)]
    fn remove(&mut self, fp: &str) {
        self.entries.remove(fp);
    }

    fn insert(&mut self, fp: String, sid: String, max_entries: usize) {
        if !self.entries.contains_key(&fp) && self.entries.len() >= max_entries {
            if let Some(oldest_key) = self
                .entries
                .iter()
                .min_by_key(|(_, (seq, _))| *seq)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest_key);
            }
        }
        let seq = self.next_seq;
        self.next_seq = self.next_seq.wrapping_add(1);
        self.entries.insert(fp, (seq, sid));
    }
}

fn claude_completed() -> &'static Mutex<ClaudeCompletedCache> {
    static CLAUDE_COMPLETED: OnceLock<Mutex<ClaudeCompletedCache>> = OnceLock::new();
    CLAUDE_COMPLETED.get_or_init(|| Mutex::new(ClaudeCompletedCache::default()))
}

fn plan_rendered_with_state(
    raw_messages: &[Value],
    rendered_messages: &[Value],
    tools: &[Value],
    model: &str,
    cwd: &str,
    state_hasher: Sha256,
) -> Plan {
    debug_assert_eq!(raw_messages.len(), rendered_messages.len());
    let sid = finalize_fp(state_hasher);

    // Walk back from the newest message looking for a committed assistant turn
    // we have already served. Longest match first: it sends the least and reads
    // the most cache. Only prefixes ending in an assistant turn can match a
    // committed session, so aborted/in-flight transcripts are never reused and
    // edited assistant turns cleanly miss and replay fresh.
    let lo = raw_messages.len().saturating_sub(MAX_LOOKBACK).max(1);
    for k in (lo..raw_messages.len()).rev() {
        if raw_messages[k - 1].get("role").and_then(Value::as_str) != Some("assistant") {
            continue;
        }
        let completed_fp = finalize_completed_fp(fingerprint_state(&raw_messages[..k], tools, model));
        let mapped = {
            let map = claude_completed().lock().unwrap_or_else(|e| e.into_inner());
            map.get(&completed_fp)
        };
        let parent = match mapped {
            Some(mapped_sid) if exists(cwd, &mapped_sid) => mapped_sid,
            _ if exists(cwd, &completed_fp) => completed_fp,
            _ => continue,
        };
        let delta = crate::protocol::transcript::render(&rendered_messages[k..]);
        // A match that produces no delta would resume and send nothing — the
        // model answers with the user's actual input missing, and it looks like
        // a normal 200. Treat it as a miss instead.
        if delta.trim().is_empty() {
            continue;
        }
        return Plan::Fork { parent, sid, delta, from: k };
    }

    Plan::Fresh { sid, prompt: crate::protocol::transcript::build(rendered_messages, tools) }
}

fn reserved_claude_sids() -> &'static Mutex<HashSet<String>> {
    static RESERVED_CLAUDE_SIDS: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    RESERVED_CLAUDE_SIDS.get_or_init(|| Mutex::new(HashSet::new()))
}

/// RAII reservation for an in-flight Claude `--session-id`. Released when `Proc`
/// drops so concurrent identical requests cannot race onto the same transcript file.
/// On clean completion, `commit(Some(assistant_msg))` records the completed-turn
/// fingerprint so `Drop` publishes the alias after the child process group is
/// torn down.
pub struct ClaudeSidGuard {
    sid: String,
    cwd: String,
    state_hasher: Sha256,
    commit_fp: Option<String>,
}

impl ClaudeSidGuard {
    /// Mark this Claude turn cleanly completed with the delivered assistant
    /// message. If `assistant_msg` is `None`, the turn is not committed so
    /// empty/failed runs are never resumable.
    pub fn commit(&mut self, assistant_msg: Option<&Value>) {
        if let Some(msg) = assistant_msg {
            let mut h = self.state_hasher.clone();
            update_message(&mut h, msg);
            self.commit_fp = Some(finalize_completed_fp(h));
        }
    }
}

impl Drop for ClaudeSidGuard {
    fn drop(&mut self) {
        if let Some(completed_fp) = &self.commit_fp {
            let src = transcript(&self.cwd, &self.sid);
            let dst = transcript(&self.cwd, completed_fp);
            if completed_fp != &self.sid
                && src.exists()
                && !dst.exists()
                && std::fs::hard_link(&src, &dst).is_err()
            {
                let _ = std::fs::copy(&src, &dst);
            }
            let mut map = claude_completed().lock().unwrap_or_else(|e| e.into_inner());
            map.insert(completed_fp.clone(), self.sid.clone(), MAX_CACHED_THREADS);
        }
        let mut reserved = reserved_claude_sids().lock().unwrap_or_else(|e| e.into_inner());
        reserved.remove(&self.sid);
    }
}

/// The CLI refuses `--session-id` when that transcript already exists — and it
/// says so on stderr while exiting 0 with no `result` line, which reads as an
/// empty success. A replayed request (an SDK retry, a client reconnect, two
/// callers with the same opening) hits this, so the writing id gets a suffix
/// until it is free on disk and unreserved in memory. The parent being resumed
/// is unaffected, so the cache still hits; only the new transcript's name changes.
pub fn plan_free_rendered(
    raw_messages: &[Value],
    rendered_messages: &[Value],
    tools: &[Value],
    model: &str,
    cwd: &str,
) -> (Plan, ClaudeSidGuard) {
    let state_hasher = fingerprint_state(raw_messages, tools, model);
    let mut p = plan_rendered_with_state(raw_messages, rendered_messages, tools, model, cwd, state_hasher.clone());
    let mut reserved = reserved_claude_sids().lock().unwrap_or_else(|e| e.into_inner());
    let base = p.sid().to_string();
    if !exists(cwd, &base) && !reserved.contains(&base) {
        reserved.insert(base.clone());
        return (
            p,
            ClaudeSidGuard { sid: base, cwd: cwd.to_string(), state_hasher, commit_fp: None },
        );
    }
    for n in 1..=u16::MAX {
        // Vary the last group, keeping the shape --session-id requires.
        let cand = format!("{}{:04x}", &base[..base.len() - 4], n);
        if !exists(cwd, &cand) && !reserved.contains(&cand) {
            reserved.insert(cand.clone());
            match &mut p {
                Plan::Fresh { sid, .. } | Plan::Fork { sid, .. } => *sid = cand.clone(),
            }
            return (
                p,
                ClaudeSidGuard { sid: cand, cwd: cwd.to_string(), state_hasher, commit_fp: None },
            );
        }
    }
    reserved.insert(base.clone());
    (
        p,
        ClaudeSidGuard { sid: base, cwd: cwd.to_string(), state_hasher, commit_fp: None },
    )
}

/// In-memory prefix-to-thread cache for CLIs that resume in place (no fork).
/// Tracks in-flight thread ids so concurrent requests with the same prefix
/// fall back to a fresh run instead of interleaving into one thread.
#[derive(Default)]
pub struct ThreadCache {
    inner: Mutex<ThreadCacheInner>,
}

#[derive(Default)]
struct ThreadCacheInner {
    by_prefix: HashMap<String, String>,
    in_flight: HashSet<String>,
}

/// RAII lease for one request against `ThreadCache`. Publication and release
/// happen in `Drop` so `Proc::drop` always kills the CLI process group before
/// another request can resume the same thread id. Dropping without `commit`
/// releases `in_flight` and conditionally evicts `parent_fp` so a dirty thread
/// is not reused.
pub struct Lease {
    cache: Arc<ThreadCache>,
    parent_fp: Option<String>,
    state_hasher: Sha256,
    target_fp: String,
    commit_fp: Option<String>,
    leased_tid: Option<String>,
    observed_tid: Option<String>,
    committed: bool,
}

pub struct Checkout {
    pub resume_id: Option<String>,
    pub prompt: String,
    pub start_idx: usize,
    pub lease: Lease,
}

impl ThreadCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Look up the longest idle cached prefix for `raw_messages` (preserving
    /// distinct media attachments) while rendering `rendered_messages` into the
    /// prompt/delta and returning `start_idx` so callers only attach media from
    /// `>= start_idx`.
    pub fn checkout_rendered(
        self: &Arc<Self>,
        raw_messages: &[Value],
        rendered_messages: &[Value],
        tools: &[Value],
        model_key: &str,
    ) -> Checkout {
        debug_assert_eq!(raw_messages.len(), rendered_messages.len());
        let state_hasher = fingerprint_state(raw_messages, tools, model_key);
        let target_fp = finalize_fp(state_hasher.clone());
        let lo = raw_messages.len().saturating_sub(MAX_LOOKBACK).max(1);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        for k in (lo..raw_messages.len()).rev() {
            let parent_fp = fingerprint(&raw_messages[..k], tools, model_key);
            let Some(tid) = inner.by_prefix.get(&parent_fp).cloned() else {
                continue;
            };
            if inner.in_flight.contains(&tid) {
                continue;
            }
            let delta = crate::protocol::transcript::render(&rendered_messages[k..]);
            if delta.trim().is_empty() {
                continue;
            }
            inner.in_flight.insert(tid.clone());
            let lease = Lease {
                cache: self.clone(),
                parent_fp: Some(parent_fp),
                state_hasher,
                target_fp,
                commit_fp: None,
                leased_tid: Some(tid.clone()),
                observed_tid: None,
                committed: false,
            };
            return Checkout {
                resume_id: Some(tid),
                prompt: delta,
                start_idx: k,
                lease,
            };
        }
        drop(inner);
        let lease = Lease {
            cache: self.clone(),
            parent_fp: None,
            state_hasher,
            target_fp,
            commit_fp: None,
            leased_tid: None,
            observed_tid: None,
            committed: false,
        };
        Checkout {
            resume_id: None,
            prompt: crate::protocol::transcript::build(rendered_messages, tools),
            start_idx: 0,
            lease,
        }
    }
}

impl Lease {
    /// Record the thread id reported by the CLI for this run.
    pub fn observe(&mut self, tid: &str) {
        if !tid.is_empty() {
            self.observed_tid = Some(tid.to_string());
        }
    }

    /// Mark this run cleanly completed. When `assistant_msg` is provided, the
    /// cached fingerprint includes the delivered assistant turn so the next
    /// request matches only when it carries that exact reply unmodified.
    pub fn commit(&mut self, assistant_msg: Option<&Value>) {
        self.commit_fp = Some(match assistant_msg {
            Some(msg) => {
                let mut h = self.state_hasher.clone();
                update_message(&mut h, msg);
                finalize_fp(h)
            }
            None => self.target_fp.clone(),
        });
        self.committed = true;
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        let mut inner = self.cache.inner.lock().unwrap_or_else(|e| e.into_inner());
        if self.committed {
            let publish_fp = self.commit_fp.as_ref().unwrap_or(&self.target_fp);
            if let Some(parent) = &self.parent_fp {
                if inner.by_prefix.get(parent) == self.leased_tid.as_ref() {
                    inner.by_prefix.remove(parent);
                }
            }
            if let Some(tid) = self.observed_tid.as_ref().or(self.leased_tid.as_ref()) {
                inner.by_prefix.retain(|_, v| v != tid);
                let can_insert = if inner.by_prefix.contains_key(publish_fp)
                    || inner.by_prefix.len() < MAX_CACHED_THREADS
                {
                    true
                } else if let Some(evict_key) = inner
                    .by_prefix
                    .iter()
                    .find(|(_, v)| !inner.in_flight.contains(v.as_str()))
                    .map(|(k, _)| k.clone())
                {
                    inner.by_prefix.remove(&evict_key);
                    true
                } else {
                    false
                };
                if can_insert {
                    inner.by_prefix.insert(publish_fp.clone(), tid.clone());
                }
            }
            if let Some(tid) = &self.leased_tid {
                inner.in_flight.remove(tid);
            }
        } else if let Some(tid) = &self.leased_tid {
            inner.in_flight.remove(tid);
            if let Some(parent) = &self.parent_fp {
                if inner.by_prefix.get(parent) == Some(tid) {
                    inner.by_prefix.remove(parent);
                }
            }
        }
    }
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
        let m = msgs(3);
        let (p, _g) = plan_free_rendered(&m, &m, &[], "sonnet", "/nonexistent-llmpipe-test");
        match p {
            Plan::Fresh { prompt, .. } => assert!(prompt.contains("m0") && prompt.contains("m2")),
            Plan::Fork { .. } => panic!("forked off a session that does not exist"),
        }
    }

    #[test]
    fn assistant_tool_calls_canonical_fingerprint_matches_client_replay() {
        let u1 = json!({"role": "user", "content": "check weather"});
        let committed = json!({
            "role": "assistant",
            "content": null,
            "tool_calls": [{
                "index": 0,
                "id": "call_123",
                "type": "function",
                "function": {"name": "get_weather", "arguments": "{\"city\":\"SF\"}"}
            }]
        });
        let client_replay = json!({
            "role": "assistant",
            "tool_calls": [{
                "id": "call_123",
                "function": {"name": "get_weather", "arguments": "{\"city\":\"SF\"}"}
            }]
        });
        let client_replay_with_type = json!({
            "role": "assistant",
            "tool_calls": [{
                "id": "call_123",
                "type": "function",
                "function": {"name": "get_weather", "arguments": "{\"city\":\"SF\"}"}
            }]
        });

        let fp_committed = fingerprint(&[u1.clone(), committed.clone()], &[], "sonnet");
        let fp_replay = fingerprint(&[u1.clone(), client_replay.clone()], &[], "sonnet");
        let fp_replay_type = fingerprint(&[u1.clone(), client_replay_with_type], &[], "sonnet");
        assert_eq!(fp_committed, fp_replay);
        assert_eq!(fp_committed, fp_replay_type);

        // End-to-end ThreadCache hit when Turn 1 commits with index+content:null
        // and Turn 2 replays without index and without content.
        let cache = Arc::new(ThreadCache::new());
        let mut c1 = cache.checkout_rendered(std::slice::from_ref(&u1), std::slice::from_ref(&u1), &[], "codex/m#");
        c1.lease.observe("T_TOOL");
        c1.lease.commit(Some(&committed));
        drop(c1);

        let tool_result = json!({"role": "tool", "tool_call_id": "call_123", "content": "65F"});
        let turn2 = vec![u1, client_replay, tool_result];
        let c2 = cache.checkout_rendered(&turn2, &turn2, &[], "codex/m#");
        assert_eq!(c2.resume_id.as_deref(), Some("T_TOOL"));
        assert_eq!(c2.start_idx, 2);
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
        let (taken, guard1) = plan_free_rendered(&msgs, &msgs, &[], "sonnet", dir.to_str().unwrap());
        let sid = match &taken {
            Plan::Fresh { sid, .. } | Plan::Fork { sid, .. } => sid.clone(),
        };
        drop(guard1);

        // Materialize the transcript the first run would have written.
        let f = transcript(dir.to_str().unwrap(), &sid);
        let pdir = project_dir(dir.to_str().unwrap());
        std::fs::create_dir_all(&pdir).unwrap();
        std::fs::write(&f, "{}").unwrap();

        let (second, _guard) = plan_free_rendered(&msgs, &msgs, &[], "sonnet", dir.to_str().unwrap());
        let sid2 = match &second {
            Plan::Fresh { sid, .. } | Plan::Fork { sid, .. } => sid.clone(),
        };

        std::fs::remove_file(&f).ok();
        std::fs::remove_dir(&pdir).ok();

        assert_ne!(sid, sid2, "replay reused a taken session id");
        assert_eq!(sid2.split('-').map(str::len).collect::<Vec<_>>(), vec![8, 4, 4, 4, 12]);
    }

    #[test]
    fn concurrent_plan_free_reserves_distinct_sids() {
        let dir = "/nonexistent-llmpipe-concurrent-test";
        let msgs = vec![json!({"role": "user", "content": "same concurrent opening"})];
        let (p1, g1) = plan_free_rendered(&msgs, &msgs, &[], "sonnet#high", dir);
        let (p2, g2) = plan_free_rendered(&msgs, &msgs, &[], "sonnet#high", dir);
        assert_ne!(p1.sid(), p2.sid(), "concurrent requests raced onto the same session id");
        let first_sid = p1.sid().to_string();
        drop(g1);
        drop(g2);
        let (p3, _g3) = plan_free_rendered(&msgs, &msgs, &[], "sonnet#high", dir);
        assert_eq!(p3.sid(), first_sid, "released reservation should be reusable");
    }

    /// Forking off the empty-prefix session would put every single-message
    /// request downstream of whatever the first such request happened to say.
    #[test]
    fn lookback_never_reaches_the_empty_prefix() {
        let empty = fingerprint(&[], &[], "sonnet");
        let msgs = vec![json!({"role": "user", "content": "solo"})];
        let (p, _g) = plan_free_rendered(&msgs, &msgs, &[], "sonnet", "/nonexistent-llmpipe-test");
        match p {
            Plan::Fresh { .. } => {}
            Plan::Fork { parent, .. } => assert_ne!(parent, empty),
        }
    }

    #[test]
    fn claude_committed_turn_resumes_with_only_user_delta_and_survives_restart() {
        let dir = std::env::temp_dir().join(format!("llmpipe-claude-commit-{}", uuid::Uuid::new_v4().simple()));
        let cwd = dir.to_str().unwrap();
        let pdir = project_dir(cwd);
        std::fs::create_dir_all(&pdir).unwrap();

        let u1 = json!({"role": "user", "content": "turn 1 question"});
        let a1 = json!({"role": "assistant", "content": "turn 1 answer"});
        let u2 = json!({"role": "user", "content": "turn 2 follow up"});

        let t1 = [u1.clone()];
        let (p1, mut g1) = plan_free_rendered(&t1, &t1, &[], "sonnet#", cwd);
        let sid1 = p1.sid().to_string();
        assert!(matches!(p1, Plan::Fresh { .. }));
        // Simulate claude writing {sid1}.jsonl on disk.
        std::fs::write(transcript(cwd, &sid1), "{\"type\":\"assistant\"}\n").unwrap();
        g1.commit(Some(&a1));
        drop(g1);

        // Turn 2: [u1, a1, u2] matches k=2 and sends ONLY [u2].
        let turn2 = vec![u1.clone(), a1.clone(), u2.clone()];
        let (p2, _g2) = plan_free_rendered(&turn2, &turn2, &[], "sonnet#", cwd);
        match p2 {
            Plan::Fork { parent, delta, from, .. } => {
                assert_eq!(parent, sid1);
                assert_eq!(from, 2);
                assert!(delta.contains("turn 2 follow up"));
                assert!(!delta.contains("turn 1 answer"), "assistant reply was duplicated in delta");
                assert!(!delta.contains("turn 1 question"));
            }
            Plan::Fresh { .. } => panic!("expected Fork after committed assistant turn"),
        }

        // Simulate a daemon restart by clearing the in-memory completed map:
        // the hardlinked {completed_fp}.jsonl on disk must still allow a hit.
        let completed_fp = finalize_completed_fp(fingerprint_state(&[u1, a1], &[], "sonnet#"));
        {
            let mut map = claude_completed().lock().unwrap_or_else(|e| e.into_inner());
            map.remove(&completed_fp);
        }
        assert!(transcript(cwd, &completed_fp).exists(), "hardlinked completed transcript missing");
        let (p2_restart, _g2_restart) = plan_free_rendered(&turn2, &turn2, &[], "sonnet#", cwd);
        match p2_restart {
            Plan::Fork { parent, delta, from, .. } => {
                assert_eq!(parent, completed_fp);
                assert_eq!(from, 2);
                assert!(delta.contains("turn 2 follow up"));
                assert!(!delta.contains("turn 1 answer"));
            }
            Plan::Fresh { .. } => panic!("expected Fork via disk hardlink after restart"),
        }

        std::fs::remove_dir_all(&pdir).ok();
    }

    #[test]
    fn claude_edited_assistant_turn_misses_and_replays_fresh() {
        let dir = std::env::temp_dir().join(format!("llmpipe-claude-edited-{}", uuid::Uuid::new_v4().simple()));
        let cwd = dir.to_str().unwrap();
        let pdir = project_dir(cwd);
        std::fs::create_dir_all(&pdir).unwrap();

        let u1 = json!({"role": "user", "content": "hello"});
        let a1 = json!({"role": "assistant", "content": "original assistant reply"});
        let a1_edited = json!({"role": "assistant", "content": "edited assistant reply"});
        let u2 = json!({"role": "user", "content": "next question"});

        let t1 = [u1.clone()];
        let (p1, mut g1) = plan_free_rendered(&t1, &t1, &[], "sonnet#", cwd);
        std::fs::write(transcript(cwd, p1.sid()), "{}\n").unwrap();
        g1.commit(Some(&a1));
        drop(g1);

        let edited_turn2 = vec![u1, a1_edited, u2];
        let (p2, _g2) = plan_free_rendered(&edited_turn2, &edited_turn2, &[], "sonnet#", cwd);
        match p2 {
            Plan::Fresh { prompt, .. } => {
                assert!(prompt.contains("hello"));
                assert!(prompt.contains("edited assistant reply"));
                assert!(prompt.contains("next question"));
            }
            Plan::Fork { .. } => panic!("edited assistant turn must not resume stale session"),
        }

        std::fs::remove_dir_all(&pdir).ok();
    }

    #[test]
    fn claude_uncommitted_transcript_is_never_reused_as_parent() {
        let dir = std::env::temp_dir().join(format!("llmpipe-claude-uncommitted-{}", uuid::Uuid::new_v4().simple()));
        let cwd = dir.to_str().unwrap();
        let pdir = project_dir(cwd);
        std::fs::create_dir_all(&pdir).unwrap();

        let u1 = json!({"role": "user", "content": "aborted turn"});
        let a1 = json!({"role": "assistant", "content": "partial reply"});
        let u2 = json!({"role": "user", "content": "retry"});

        // Turn 1 writes a transcript on disk, then aborts without calling commit.
        let t1 = [u1.clone()];
        let (p1, g1) = plan_free_rendered(&t1, &t1, &[], "sonnet#", cwd);
        std::fs::write(transcript(cwd, p1.sid()), "{}\n").unwrap();
        drop(g1);

        // Even if a request ending in an assistant turn aborts on disk, its raw
        // sid is domain-separated from completed_fp so it can never be matched.
        let aborted = [u1.clone(), a1.clone()];
        let (p_aborted_asst, g_aborted_asst) = plan_free_rendered(&aborted, &aborted, &[], "sonnet#", cwd);
        std::fs::write(transcript(cwd, p_aborted_asst.sid()), "{}\n").unwrap();
        drop(g_aborted_asst);

        let turn2 = vec![u1, a1, u2];
        let (p2, _g2) = plan_free_rendered(&turn2, &turn2, &[], "sonnet#", cwd);
        assert!(matches!(p2, Plan::Fresh { .. }), "uncommitted transcript was reused as parent");

        std::fs::remove_dir_all(&pdir).ok();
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
        assert_eq!(
            p,
            Path::new(&config_dir()).join("projects/-Users-x--llmpipe-cwd/abc.jsonl"),
            "{}",
            p.display()
        );
        assert!(
            p.ends_with("claude/projects/-Users-x--llmpipe-cwd/abc.jsonl"),
            "{}",
            p.display()
        );
    }

    #[test]
    fn claude_completed_cache_evicts_oldest_entry() {
        let mut cache = ClaudeCompletedCache::default();
        cache.insert("fp0".into(), "sid0".into(), 3);
        cache.insert("fp1".into(), "sid1".into(), 3);
        cache.insert("fp2".into(), "sid2".into(), 3);

        // Inserting a 4th distinct key evicts the oldest ("fp0").
        cache.insert("fp3".into(), "sid3".into(), 3);
        assert_eq!(cache.get("fp0"), None);
        assert_eq!(cache.get("fp1").as_deref(), Some("sid1"));
        assert_eq!(cache.get("fp2").as_deref(), Some("sid2"));
        assert_eq!(cache.get("fp3").as_deref(), Some("sid3"));

        // Updating "fp1" refreshes its age so "fp2" becomes the oldest and gets evicted next.
        cache.insert("fp1".into(), "sid1-new".into(), 3);
        cache.insert("fp4".into(), "sid4".into(), 3);
        assert_eq!(cache.get("fp2"), None);
        assert_eq!(cache.get("fp1").as_deref(), Some("sid1-new"));
        assert_eq!(cache.get("fp3").as_deref(), Some("sid3"));
        assert_eq!(cache.get("fp4").as_deref(), Some("sid4"));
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

    #[test]
    fn sweep_dir_recurses_and_removes_only_cold_jsonl() {
        let root = std::env::temp_dir().join(format!("llmpipe-sweep-dir-{}", std::process::id()));
        let nested = root.join("2026").join("12").join("20");
        std::fs::create_dir_all(&nested).unwrap();

        let warm = nested.join("warm.jsonl");
        let cold = nested.join("cold.jsonl");
        let other = nested.join("notes.txt");
        for f in [&warm, &cold, &other] {
            std::fs::write(f, "{}").unwrap();
        }
        let old = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
        filetime::set_file_mtime(&cold, filetime::FileTime::from_system_time(old)).unwrap();
        filetime::set_file_mtime(&other, filetime::FileTime::from_system_time(old)).unwrap();

        let n = sweep_dir(&root, std::time::Duration::from_secs(600));
        let (w, c, o) = (warm.exists(), cold.exists(), other.exists());
        std::fs::remove_dir_all(&root).ok();

        assert_eq!(n, 1);
        assert!(w, "removed warm jsonl");
        assert!(!c, "kept cold jsonl");
        assert!(o, "removed non-jsonl");
    }
}

#[cfg(test)]
mod thread_cache {
    use super::*;
    use serde_json::json;

    fn turn_msgs(n: usize) -> Vec<Value> {
        (0..n).map(|i| json!({"role": "user", "content": format!("turn-{i}")})).collect()
    }

    #[test]
    fn fresh_observe_commit_then_resume_matches_prefix() {
        let cache = Arc::new(ThreadCache::new());
        let m1 = turn_msgs(1);
        let mut c1 = cache.checkout_rendered(&m1, &m1, &[], "codex/gpt-6.2-sol#");
        assert!(c1.resume_id.is_none());
        assert!(c1.prompt.contains("turn-0"));
        c1.lease.observe("T1");
        c1.lease.commit(None);
        drop(c1);

        let m2 = turn_msgs(2);
        let c2 = cache.checkout_rendered(&m2, &m2, &[], "codex/gpt-6.2-sol#");
        assert_eq!(c2.resume_id.as_deref(), Some("T1"));
        assert!(c2.prompt.contains("turn-1"));
        assert!(!c2.prompt.contains("turn-0"));
    }

    #[test]
    fn concurrent_conflict_falls_back_to_fresh() {
        let cache = Arc::new(ThreadCache::new());
        let m1 = turn_msgs(1);
        let mut c1 = cache.checkout_rendered(&m1, &m1, &[], "codex/m#");
        c1.lease.observe("T1");
        c1.lease.commit(None);
        drop(c1);

        // Turn 2a holds lease on T1.
        let m2a = vec![
            json!({"role": "user", "content": "turn-0"}),
            json!({"role": "user", "content": "branch-a"}),
        ];
        let c2a = cache.checkout_rendered(&m2a, &m2a, &[], "codex/m#");
        assert_eq!(c2a.resume_id.as_deref(), Some("T1"));

        // Concurrent Turn 2b with same prefix must not receive T1.
        let m2b = vec![
            json!({"role": "user", "content": "turn-0"}),
            json!({"role": "user", "content": "branch-b"}),
        ];
        let c2b = cache.checkout_rendered(&m2b, &m2b, &[], "codex/m#");
        assert!(c2b.resume_id.is_none(), "concurrent request received an in-flight thread");
        assert!(c2b.prompt.contains("turn-0") && c2b.prompt.contains("branch-b"));
    }

    #[test]
    fn drop_without_commit_releases_in_flight_and_evicts_parent() {
        let cache = Arc::new(ThreadCache::new());
        let m1 = turn_msgs(1);
        let mut c1 = cache.checkout_rendered(&m1, &m1, &[], "codex/m#");
        c1.lease.observe("T1");
        c1.lease.commit(None);
        drop(c1);

        let m2 = turn_msgs(2);
        {
            let c2 = cache.checkout_rendered(&m2, &m2, &[], "codex/m#");
            assert_eq!(c2.resume_id.as_deref(), Some("T1"));
            // Dropped without commit (aborted/failed/timed out).
        }

        // in_flight must be cleared and parent_fp evicted so dirty T1 is never reused.
        {
            let inner = cache.inner.lock().unwrap();
            assert!(!inner.in_flight.contains("T1"));
            assert!(inner.by_prefix.is_empty());
        }
        let c_retry = cache.checkout_rendered(&m2, &m2, &[], "codex/m#");
        assert!(c_retry.resume_id.is_none(), "dirty thread was reused after aborted resume");
        assert!(c_retry.prompt.contains("turn-0") && c_retry.prompt.contains("turn-1"));
    }

    #[test]
    fn commit_advances_mapping_from_parent_to_target() {
        let cache = Arc::new(ThreadCache::new());
        let m1 = turn_msgs(1);
        let mut c1 = cache.checkout_rendered(&m1, &m1, &[], "codex/m#");
        c1.lease.observe("T1");
        c1.lease.commit(None);
        drop(c1);

        let m2 = turn_msgs(2);
        let mut c2 = cache.checkout_rendered(&m2, &m2, &[], "codex/m#");
        assert_eq!(c2.resume_id.as_deref(), Some("T1"));
        c2.lease.commit(None);
        drop(c2);

        // Old parent prefix (m1) is no longer mapped; m2 -> T1 is now mapped for Turn 3.
        let m2_other = vec![
            json!({"role": "user", "content": "turn-0"}),
            json!({"role": "user", "content": "other"}),
        ];
        let c_other = cache.checkout_rendered(&m2_other, &m2_other, &[], "codex/m#");
        assert!(c_other.resume_id.is_none(), "stale parent prefix still matched after commit");

        let m3 = turn_msgs(3);
        let c3 = cache.checkout_rendered(&m3, &m3, &[], "codex/m#");
        assert_eq!(c3.resume_id.as_deref(), Some("T1"));
        assert!(c3.prompt.contains("turn-2"));
        assert!(!c3.prompt.contains("turn-1"));
    }

    #[test]
    fn commit_holds_in_flight_until_lease_is_dropped() {
        let cache = Arc::new(ThreadCache::new());
        let m1 = turn_msgs(1);
        let mut c1 = cache.checkout_rendered(&m1, &m1, &[], "codex/m#");
        c1.lease.observe("T1");
        c1.lease.commit(None);
        drop(c1);

        let m2 = turn_msgs(2);
        let mut c2 = cache.checkout_rendered(&m2, &m2, &[], "codex/m#");
        assert_eq!(c2.resume_id.as_deref(), Some("T1"));
        c2.lease.commit(None);

        // While c2 is still alive (before Proc::drop finishes), T1 stays in_flight
        // and m2 is not yet published.
        {
            let inner = cache.inner.lock().unwrap();
            assert!(inner.in_flight.contains("T1"));
        }
        let m3 = turn_msgs(3);
        let c3_before_drop = cache.checkout_rendered(&m3, &m3, &[], "codex/m#");
        assert!(c3_before_drop.resume_id.is_none(), "thread became reusable before lease dropped");

        drop(c2);

        let c3_after_drop = cache.checkout_rendered(&m3, &m3, &[], "codex/m#");
        assert_eq!(c3_after_drop.resume_id.as_deref(), Some("T1"));
    }

    #[test]
    fn conditional_eviction_preserves_concurrent_replacement_mapping() {
        let cache = Arc::new(ThreadCache::new());
        let m1 = turn_msgs(1);
        let mut c1 = cache.checkout_rendered(&m1, &m1, &[], "codex/m#");
        c1.lease.observe("T1");
        c1.lease.commit(None);
        drop(c1);

        // Request A resumes T1 from parent prefix m1.
        let m2 = turn_msgs(2);
        let mut c_a = cache.checkout_rendered(&m2, &m2, &[], "codex/m#");
        assert_eq!(c_a.resume_id.as_deref(), Some("T1"));

        // Concurrent fresh request B runs for m1 and publishes m1 -> T2.
        let mut c_b = cache.checkout_rendered(&m1, &m1, &[], "codex/m#");
        c_b.lease.observe("T2");
        c_b.lease.commit(None);
        drop(c_b);

        // When request A commits and drops, it must not evict m1 -> T2.
        c_a.lease.commit(None);
        drop(c_a);

        let m2_other = vec![
            json!({"role": "user", "content": "turn-0"}),
            json!({"role": "user", "content": "other"}),
        ];
        let c_c = cache.checkout_rendered(&m2_other, &m2_other, &[], "codex/m#");
        assert_eq!(c_c.resume_id.as_deref(), Some("T2"), "committed drop evicted replacement mapping");

        // Concurrent fresh request D replaces m1 -> T3 while c_c holds T2.
        let mut c_d = cache.checkout_rendered(&m1, &m1, &[], "codex/m#");
        c_d.lease.observe("T3");
        c_d.lease.commit(None);
        drop(c_d);

        // Uncommitted drop of c_c must also preserve m1 -> T3.
        drop(c_c);

        let c_e = cache.checkout_rendered(&m2_other, &m2_other, &[], "codex/m#");
        assert_eq!(c_e.resume_id.as_deref(), Some("T3"), "uncommitted drop evicted replacement mapping");
    }

    #[test]
    fn cache_enforces_max_cached_threads_cap() {
        let cache = Arc::new(ThreadCache::new());
        for i in 0..(MAX_CACHED_THREADS + 5) {
            let m = vec![json!({"role": "user", "content": format!("uniq-{i}")})];
            let mut c = cache.checkout_rendered(&m, &m, &[], "codex/m#");
            c.lease.observe(&format!("T{i}"));
            c.lease.commit(None);
            drop(c);
        }
        let inner = cache.inner.lock().unwrap();
        assert_eq!(inner.by_prefix.len(), MAX_CACHED_THREADS);
    }

    #[test]
    fn checkout_rendered_hashes_raw_and_reports_start_idx() {
        let cache = Arc::new(ThreadCache::new());
        let raw1 = vec![json!({"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,AAAA"}}]})];
        let ren1 = vec![json!({"role": "user", "content": [{"type": "text", "text": "[attached image]"}]})];
        let mut c1 = cache.checkout_rendered(&raw1, &ren1, &[], "codex/m#");
        assert!(c1.resume_id.is_none());
        assert_eq!(c1.start_idx, 0);
        c1.lease.observe("T1");
        c1.lease.commit(None);
        drop(c1);

        // Different raw image with identical placeholder must NOT resume T1.
        let raw_other = vec![
            json!({"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,BBBB"}}]}),
            json!({"role": "user", "content": "follow up"}),
        ];
        let ren_other = vec![
            json!({"role": "user", "content": [{"type": "text", "text": "[attached image]"}]}),
            json!({"role": "user", "content": "follow up"}),
        ];
        let c_other = cache.checkout_rendered(&raw_other, &ren_other, &[], "codex/m#");
        assert!(c_other.resume_id.is_none(), "distinct image collided on placeholder");
        assert_eq!(c_other.start_idx, 0);

        // Same raw image prefix DOES resume T1 with start_idx = 1.
        let raw2 = vec![
            raw1[0].clone(),
            json!({"role": "user", "content": "follow up"}),
        ];
        let ren2 = vec![
            ren1[0].clone(),
            json!({"role": "user", "content": "follow up"}),
        ];
        let c2 = cache.checkout_rendered(&raw2, &ren2, &[], "codex/m#");
        assert_eq!(c2.resume_id.as_deref(), Some("T1"));
        assert_eq!(c2.start_idx, 1);
        assert!(c2.prompt.contains("follow up"));
        assert!(!c2.prompt.contains("[attached image]"));
    }

    #[test]
    fn assistant_turn_is_included_in_completed_fingerprint() {
        let cache = Arc::new(ThreadCache::new());
        let u1 = json!({"role": "user", "content": "hello"});
        let a1 = json!({"role": "assistant", "content": "hi there"});
        let u2 = json!({"role": "user", "content": "how are you?"});

        let mut c1 = cache.checkout_rendered(std::slice::from_ref(&u1), std::slice::from_ref(&u1), &[], "codex/m#");
        assert!(c1.resume_id.is_none());
        c1.lease.observe("T1");
        c1.lease.commit(Some(&a1));
        drop(c1);

        let turn2 = vec![u1, a1, u2];
        let c2 = cache.checkout_rendered(&turn2, &turn2, &[], "codex/m#");
        assert_eq!(c2.resume_id.as_deref(), Some("T1"));
        assert_eq!(c2.start_idx, 2);
        assert!(c2.prompt.contains("how are you?"));
        assert!(!c2.prompt.contains("hi there"), "assistant reply must not be duplicated in delta");
        assert!(!c2.prompt.contains("hello"));
    }

    #[test]
    fn edited_assistant_turn_misses_cache_and_replays_fresh() {
        let cache = Arc::new(ThreadCache::new());
        let u1 = json!({"role": "user", "content": "hello"});
        let a1 = json!({"role": "assistant", "content": "original reply"});
        let a1_edited = json!({"role": "assistant", "content": "edited reply"});
        let u2 = json!({"role": "user", "content": "follow up"});

        let mut c1 = cache.checkout_rendered(std::slice::from_ref(&u1), std::slice::from_ref(&u1), &[], "codex/m#");
        c1.lease.observe("T1");
        c1.lease.commit(Some(&a1));
        drop(c1);

        let turn2_edited = vec![u1, a1_edited, u2];
        let c2 = cache.checkout_rendered(&turn2_edited, &turn2_edited, &[], "codex/m#");
        assert!(c2.resume_id.is_none(), "edited assistant turn must not resume stale thread");
        assert_eq!(c2.start_idx, 0);
        assert!(c2.prompt.contains("hello"));
        assert!(c2.prompt.contains("edited reply"));
        assert!(c2.prompt.contains("follow up"));
    }
}
