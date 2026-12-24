//! Model alias and automatic fallback chain configuration, persisted at
//! `<LLMPIPE_HOME>/routing.json` and hot-updated via `GET/PUT /routing`.

use super::{route, write_atomic_file, Backend};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};

const MAX_ALIASES: usize = 64;
const MAX_FALLBACK_KEYS: usize = 64;
const MAX_FALLBACKS_PER_KEY: usize = 4;
const MAX_ALIAS_HOPS: usize = 4;
const MAX_CANDIDATES: usize = 5;

#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoutingConfig {
    #[serde(default)]
    pub aliases: BTreeMap<String, String>,
    #[serde(default)]
    pub fallbacks: BTreeMap<String, Vec<String>>,
}

fn validate_token(label: &str, value: &str) -> Result<(), String> {
    if value.is_empty() {
        return Err(format!("{label} must not be empty"));
    }
    if value.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(format!(
            "{label} `{value}` must not contain control characters or whitespace"
        ));
    }
    Ok(())
}

fn validate_fallback_key(key: &str, aliases: &BTreeMap<String, String>) -> Result<(), String> {
    validate_token("fallback key", key)?;
    if key == "*" || aliases.contains_key(key) {
        return Ok(());
    }
    if let Some(prefix) = key.strip_suffix("/*") {
        if Backend::ALL.iter().any(|b| b.spec().id == prefix) {
            return Ok(());
        }
        let known: Vec<_> = Backend::ALL
            .iter()
            .map(|b| format!("{}/*", b.spec().id))
            .collect();
        return Err(format!(
            "unknown backend wildcard `{key}`; use `*` or one of {}",
            known.join(", ")
        ));
    }
    if key.contains('*') {
        return Err(format!(
            "invalid fallback key `{key}`; wildcards must be `*` or `<backend>/*`"
        ));
    }
    route(key)
        .map(|_| ())
        .map_err(|e| format!("invalid fallback key `{key}`: {e}"))
}

impl RoutingConfig {
    pub fn validate(&self) -> Result<(), String> {
        if self.aliases.len() > MAX_ALIASES {
            return Err(format!(
                "too many aliases ({}); maximum is {MAX_ALIASES}",
                self.aliases.len()
            ));
        }
        if self.fallbacks.len() > MAX_FALLBACK_KEYS {
            return Err(format!(
                "too many fallback entries ({}); maximum is {MAX_FALLBACK_KEYS}",
                self.fallbacks.len()
            ));
        }

        for (alias, target) in &self.aliases {
            validate_token("alias key", alias)?;
            validate_token("alias target", target)?;
            if target.contains('*') {
                return Err(format!(
                    "alias target `{target}` for `{alias}` must not contain `*`"
                ));
            }
            route(target)
                .map_err(|e| format!("invalid alias target `{target}` for `{alias}`: {e}"))?;
        }

        for start in self.aliases.keys() {
            let mut visited = HashSet::new();
            visited.insert(start.as_str());
            let mut cur = start.as_str();
            let mut hops = 0usize;
            while let Some(next) = self.aliases.get(cur) {
                hops += 1;
                if !visited.insert(next.as_str()) {
                    return Err(format!("alias cycle detected involving `{start}`"));
                }
                if hops > MAX_ALIAS_HOPS {
                    return Err(format!(
                        "alias chain for `{start}` exceeds maximum of {MAX_ALIAS_HOPS} hops"
                    ));
                }
                cur = next.as_str();
            }
        }

        for (key, targets) in &self.fallbacks {
            validate_fallback_key(key, &self.aliases)?;
            if targets.len() > MAX_FALLBACKS_PER_KEY {
                return Err(format!(
                    "fallback list for `{key}` has {} entries; maximum is {MAX_FALLBACKS_PER_KEY}",
                    targets.len()
                ));
            }
            for target in targets {
                validate_token("fallback target", target)?;
                if target.contains('*') {
                    return Err(format!(
                        "fallback target `{target}` for `{key}` must not contain `*`"
                    ));
                }
                route(target)
                    .map_err(|e| format!("invalid fallback target `{target}` for `{key}`: {e}"))?;
            }
        }

        Ok(())
    }

    /// Follow `aliases` up to `MAX_ALIAS_HOPS` hops (with a cycle guard) and
    /// return the final resolved model string.
    pub fn resolve_alias<'a>(&'a self, requested: &'a str) -> &'a str {
        let mut cur = requested;
        let mut visited = HashSet::new();
        visited.insert(cur);
        for _ in 0..MAX_ALIAS_HOPS {
            let Some(next) = self.aliases.get(cur) else {
                break;
            };
            if !visited.insert(next.as_str()) {
                break;
            }
            cur = next.as_str();
        }
        cur
    }

    /// Build the ordered, deduplicated list of candidate model strings to try
    /// for `requested`, capped at 5 entries.
    pub fn candidates(&self, requested: &str) -> Vec<String> {
        let primary = self.resolve_alias(requested);
        let mut out = vec![primary.to_string()];

        let fallback_list = self
            .fallbacks
            .get(primary)
            .or_else(|| (primary != requested).then(|| self.fallbacks.get(requested)).flatten())
            .or_else(|| {
                route(primary)
                    .ok()
                    .and_then(|(b, _)| self.fallbacks.get(&format!("{}/*", b.spec().id)))
            })
            .or_else(|| self.fallbacks.get("*"));

        if let Some(entries) = fallback_list {
            for entry in entries {
                if out.len() >= MAX_CANDIDATES {
                    break;
                }
                let resolved = self.resolve_alias(entry);
                if !out.iter().any(|existing| existing == resolved) {
                    out.push(resolved.to_string());
                }
            }
        }

        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReplaceError {
    Invalid(String),
    Persist(String),
}

struct RoutingStoreInner {
    path: PathBuf,
    config: RwLock<RoutingConfig>,
    persist_lock: Mutex<()>,
}

/// On-disk + in-memory routing table loaded from `<LLMPIPE_HOME>/routing.json`.
pub struct RoutingStore {
    inner: Arc<RoutingStoreInner>,
}

fn backup_corrupt_file(path: &Path) {
    let mut bad = path.as_os_str().to_os_string();
    bad.push(".bad");
    let bad_path = PathBuf::from(bad);
    if let Err(e) = std::fs::rename(path, &bad_path) {
        eprintln!(
            "warning: could not back up corrupt routing config {} to {}: {e}",
            path.display(),
            bad_path.display()
        );
    } else {
        eprintln!(
            "warning: backed up corrupt routing config to {}",
            bad_path.display()
        );
    }
}

impl RoutingStore {
    /// Load and validate routing config from `path`. Missing files start empty;
    /// corrupt or invalid files log a warning, are renamed to `routing.json.bad`
    /// (best effort), and fall back to an empty config.
    pub fn load(path: PathBuf) -> Self {
        let cfg = match std::fs::read_to_string(&path) {
            Ok(raw) => match serde_json::from_str::<RoutingConfig>(&raw) {
                Ok(parsed) => match parsed.validate() {
                    Ok(()) => parsed,
                    Err(e) => {
                        eprintln!(
                            "warning: invalid routing config at {}: {e}; using empty config",
                            path.display()
                        );
                        backup_corrupt_file(&path);
                        RoutingConfig::default()
                    }
                },
                Err(e) => {
                    eprintln!(
                        "warning: failed to parse routing config at {}: {e}; using empty config",
                        path.display()
                    );
                    backup_corrupt_file(&path);
                    RoutingConfig::default()
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => RoutingConfig::default(),
            Err(e) => {
                eprintln!(
                    "warning: failed to read routing config at {}: {e}; using empty config",
                    path.display()
                );
                RoutingConfig::default()
            }
        };
        Self {
            inner: Arc::new(RoutingStoreInner {
                path,
                config: RwLock::new(cfg),
                persist_lock: Mutex::new(()),
            }),
        }
    }

    pub async fn snapshot(&self) -> RoutingConfig {
        self.inner.config.read().await.clone()
    }

    /// Validate `next`, then run the atomic disk write (`0600`) and in-memory
    /// `RwLock` update inside a spawned task under `persist_lock` so a client
    /// disconnect mid-PUT cannot leave disk and memory out of sync.
    pub async fn replace(&self, next: RoutingConfig) -> Result<(), ReplaceError> {
        next.validate().map_err(ReplaceError::Invalid)?;
        let inner = self.inner.clone();
        tokio::spawn(async move {
            let _guard = inner.persist_lock.lock().await;
            let json = serde_json::to_string_pretty(&next)
                .map_err(|e| ReplaceError::Persist(format!("failed to serialize routing config: {e}")))?;
            let path = inner.path.clone();
            tokio::task::spawn_blocking(move || write_atomic_file(&path, json.as_bytes()))
                .await
                .map_err(|e| ReplaceError::Persist(format!("failed to persist routing config: {e}")))?
                .map_err(|e| ReplaceError::Persist(format!("failed to persist routing config: {e}")))?;
            *inner.config.write().await = next;
            Ok(())
        })
        .await
        .map_err(|e| ReplaceError::Persist(format!("failed to persist routing config: {e}")))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_routing_path(label: &str) -> PathBuf {
        std::env::temp_dir()
            .join(format!(
                "llmpipe-routing-{label}-{}",
                uuid::Uuid::new_v4().simple()
            ))
            .join("routing.json")
    }

    #[test]
    fn alias_resolution_single_and_multi_hop() {
        let mut cfg = RoutingConfig::default();
        cfg.aliases.insert("fast".into(), "claude-haiku-4-5".into());
        cfg.aliases.insert("a".into(), "b".into());
        cfg.aliases.insert("b".into(), "c".into());
        cfg.aliases.insert("c".into(), "d".into());
        cfg.aliases.insert("d".into(), "codex/gpt-6.2-sol".into());
        assert!(cfg.validate().is_ok());

        assert_eq!(cfg.resolve_alias("fast"), "claude-haiku-4-5");
        assert_eq!(cfg.resolve_alias("a"), "codex/gpt-6.2-sol");
        assert_eq!(cfg.resolve_alias("unaliased"), "unaliased");
    }

    #[test]
    fn alias_cycles_and_excess_hops_are_rejected() {
        let mut self_cycle = RoutingConfig::default();
        self_cycle.aliases.insert("loop".into(), "loop".into());
        assert!(self_cycle.validate().is_err());

        let mut two_cycle = RoutingConfig::default();
        two_cycle.aliases.insert("x".into(), "y".into());
        two_cycle.aliases.insert("y".into(), "x".into());
        assert!(two_cycle.validate().is_err());

        // 5 hops exceeds MAX_ALIAS_HOPS (4).
        let mut too_deep = RoutingConfig::default();
        too_deep.aliases.insert("h1".into(), "h2".into());
        too_deep.aliases.insert("h2".into(), "h3".into());
        too_deep.aliases.insert("h3".into(), "h4".into());
        too_deep.aliases.insert("h4".into(), "h5".into());
        too_deep.aliases.insert("h5".into(), "sonnet".into());
        assert!(too_deep.validate().is_err());
    }

    #[test]
    fn fallback_precedence_and_deduplication() {
        let mut cfg = RoutingConfig::default();
        cfg.aliases.insert("smart".into(), "claude-opus-5".into());
        cfg.aliases.insert("backup".into(), "codex/gpt-6.2-sol".into());

        // Global wildcard
        cfg.fallbacks
            .insert("*".into(), vec!["agy/gemini-4-carbon-medium".into()]);
        // Backend wildcard
        cfg.fallbacks
            .insert("claude/*".into(), vec!["backup".into(), "agy/gemini-4-neon-medium".into()]);
        // Exact alias key
        cfg.fallbacks
            .insert("smart".into(), vec!["codex/gpt-6-astra".into()]);
        // Exact resolved primary key (highest precedence)
        cfg.fallbacks.insert(
            "claude-opus-5".into(),
            vec![
                "claude-opus-5".into(), // duplicate of primary
                "backup".into(),        // resolves to codex/gpt-6.2-sol
                "codex/gpt-6.2-sol".into(), // duplicate after alias resolution
                "agy/gemini-4-carbon-low".into(),
            ],
        );
        assert!(cfg.validate().is_ok());

        // 1. Exact primary beats exact alias key, backend wildcard, and global wildcard;
        //    deduplicates after alias resolution.
        assert_eq!(
            cfg.candidates("smart"),
            vec![
                "claude-opus-5",
                "codex/gpt-6.2-sol",
                "agy/gemini-4-carbon-low",
            ]
        );

        // 2. Remove exact primary -> falls back to exact requested alias key.
        cfg.fallbacks.remove("claude-opus-5");
        assert_eq!(
            cfg.candidates("smart"),
            vec!["claude-opus-5", "codex/gpt-6-astra"]
        );

        // 3. Remove exact requested alias key -> falls back to backend wildcard `claude/*`.
        cfg.fallbacks.remove("smart");
        assert_eq!(
            cfg.candidates("smart"),
            vec![
                "claude-opus-5",
                "codex/gpt-6.2-sol",
                "agy/gemini-4-neon-medium",
            ]
        );

        // 4. Codex model has no exact or `codex/*` rule -> falls back to global `*`.
        assert_eq!(
            cfg.candidates("codex/gpt-6.2-sol"),
            vec!["codex/gpt-6.2-sol", "agy/gemini-4-carbon-medium"]
        );
    }

    #[test]
    fn validation_rejects_invalid_backends_and_bad_tokens() {
        let mut bad_alias = RoutingConfig::default();
        bad_alias
            .aliases
            .insert("fast".into(), "openai/gpt-4o".into());
        assert!(bad_alias.validate().is_err());

        let mut bad_fb_target = RoutingConfig::default();
        bad_fb_target
            .fallbacks
            .insert("*".into(), vec!["anthropic/claude-opus-5".into()]);
        assert!(bad_fb_target.validate().is_err());

        let mut bad_fb_wildcard = RoutingConfig::default();
        bad_fb_wildcard
            .fallbacks
            .insert("openai/*".into(), vec!["sonnet".into()]);
        assert!(bad_fb_wildcard.validate().is_err());

        let mut whitespace_key = RoutingConfig::default();
        whitespace_key
            .aliases
            .insert("my alias".into(), "sonnet".into());
        assert!(whitespace_key.validate().is_err());

        let mut nul_val = RoutingConfig::default();
        nul_val.aliases.insert("x".into(), "son\0net".into());
        assert!(nul_val.validate().is_err());

        let mut empty_key = RoutingConfig::default();
        empty_key.aliases.insert("".into(), "sonnet".into());
        assert!(empty_key.validate().is_err());

        // Wildcards are rejected in alias targets and fallback targets.
        let mut wildcard_alias_target = RoutingConfig::default();
        wildcard_alias_target
            .aliases
            .insert("fast".into(), "claude/*".into());
        assert!(wildcard_alias_target.validate().is_err());

        let mut bare_star_alias = RoutingConfig::default();
        bare_star_alias.aliases.insert("fast".into(), "*".into());
        assert!(bare_star_alias.validate().is_err());

        let mut wildcard_fb_target = RoutingConfig::default();
        wildcard_fb_target
            .fallbacks
            .insert("claude/*".into(), vec!["codex/*".into()]);
        assert!(wildcard_fb_target.validate().is_err());

        let mut bare_star_fb_target = RoutingConfig::default();
        bare_star_fb_target
            .fallbacks
            .insert("claude/*".into(), vec!["*".into()]);
        assert!(bare_star_fb_target.validate().is_err());

        // MAX_FALLBACKS_PER_KEY is 4.
        let mut too_many_fallbacks = RoutingConfig::default();
        too_many_fallbacks.fallbacks.insert(
            "*".into(),
            vec![
                "claude-opus-5".into(),
                "claude-sonnet-5".into(),
                "claude-haiku-4-5".into(),
                "codex/gpt-6.2-sol".into(),
                "agy/gemini-4-carbon-low".into(),
            ],
        );
        assert!(too_many_fallbacks.validate().is_err());

        // Fallback key matching a defined alias key (even with an unknown prefix) is allowed.
        let mut aliased_fb_key = RoutingConfig::default();
        aliased_fb_key
            .aliases
            .insert("openai/gpt-4o".into(), "codex/gpt-6.2-sol".into());
        aliased_fb_key
            .fallbacks
            .insert("openai/gpt-4o".into(), vec!["claude-sonnet-5".into()]);
        assert!(aliased_fb_key.validate().is_ok());
        assert_eq!(
            aliased_fb_key.candidates("openai/gpt-4o"),
            vec!["codex/gpt-6.2-sol", "claude-sonnet-5"]
        );
    }

    #[test]
    fn deserialization_denies_unknown_fields() {
        let raw = r#"{"aliases": {}, "fallbacks": {}, "extra": true}"#;
        assert!(serde_json::from_str::<RoutingConfig>(raw).is_err());
    }

    #[tokio::test]
    async fn routing_store_atomic_roundtrip_and_corrupt_fallback() {
        let path = temp_routing_path("roundtrip");
        let store = RoutingStore::load(path.clone());
        assert_eq!(store.snapshot().await, RoutingConfig::default());

        let mut next = RoutingConfig::default();
        next.aliases
            .insert("fast".into(), "claude-haiku-4-5".into());
        next.fallbacks
            .insert("claude/*".into(), vec!["codex/gpt-6.2-sol".into()]);

        store.replace(next.clone()).await.expect("replace succeeds");
        assert_eq!(store.snapshot().await, next);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "routing.json mode should be 0600, got {mode:o}");
        }

        let reloaded = RoutingStore::load(path.clone());
        assert_eq!(reloaded.snapshot().await, next);

        // Corrupt file falls back to empty config without panicking and is backed up to `.bad`.
        std::fs::write(&path, "{not valid json").unwrap();
        let corrupt = RoutingStore::load(path.clone());
        assert_eq!(corrupt.snapshot().await, RoutingConfig::default());
        let bad_path = path.with_file_name("routing.json.bad");
        assert!(bad_path.exists(), "corrupt file should be backed up to routing.json.bad");
        assert_eq!(std::fs::read_to_string(&bad_path).unwrap(), "{not valid json");

        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
