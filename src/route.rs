//! Which backend serves a request, OpenRouter-style: the `model` field is
//! `<backend>/<model>`, so one endpoint fronts every subscription and a client
//! switches provider by changing a string.
//!
//! A bare name (`sonnet`, `claude-opus-5`, `opus[1m]`) is claude's, as it was
//! before backends existed: every client configured against the old gateway
//! keeps working unchanged.

#[derive(Debug, PartialEq, Eq, Hash, Clone, Copy)]
pub enum Backend {
    Claude,
    Codex,
    Agy,
}

/// Split a requested model into the backend that serves it and the model name
/// that backend's CLI receives.
///
/// The returned name is passed on as-is: the claude path still runs it through
/// its alias table, and an empty name still means that backend's default.
/// `Err` carries a message for the client — it becomes a 400 naming the
/// problem, never a silent fallback to some other backend.
pub fn route(requested: &str) -> Result<(Backend, &str), String> {
    let Some((prefix, model)) = requested.split_once('/') else {
        return Ok((Backend::Claude, requested));
    };
    BACKENDS
        .iter()
        .find(|(p, _)| *p == prefix)
        .map(|(_, b)| (*b, model))
        .ok_or_else(|| {
            let known: Vec<_> = BACKENDS.iter().map(|(p, _)| format!("{p}/")).collect();
            format!("unknown backend `{prefix}/` in model `{requested}`; use one of {}", known.join(", "))
        })
}

/// One row per backend. An OpenRouter name like `anthropic/claude-opus-5` is
/// refused rather than aliased: which subscription a request spends should be
/// readable from the model string alone.
const BACKENDS: &[(&str, Backend)] = &[
    ("claude", Backend::Claude),
    ("codex", Backend::Codex),
    ("agy", Backend::Agy),
];

#[cfg(test)]
mod tests {
    use super::*;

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
}
