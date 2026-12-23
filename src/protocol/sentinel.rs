//! Incremental parser for <tool_call>{...}</tool_call> sentinels in a token stream.
//!
//! The model emits tool calls as text, split arbitrarily across deltas
//! (measured: `<tool_call>{"name": "get_weather", "arguments": {"city":` /
//! ` "Osaka", "unit": "c"}}\n</tool_call>`), so we buffer from the open tag
//! until the close tag before deciding text-vs-call.

/// Matched as a prefix, not a whole tag: prior turns are rendered back with an
/// `id=` attribute, so the model sees that form and reproduces it. Requiring the
/// bare tag made those calls parse as plain text and silently end the tool loop.
const OPEN: &str = "<tool_call";
const CLOSE: &str = "</tool_call>";

#[derive(Debug, PartialEq)]
pub enum Event {
    Text(String),
    /// Raw JSON body between the tags, whitespace-trimmed.
    Call(String),
}

#[derive(Default)]
pub struct Sentinel {
    buf: String,
    in_call: bool,
}

impl Sentinel {
    pub fn push(&mut self, chunk: &str) -> Vec<Event> {
        self.buf.push_str(chunk);
        let mut out = Vec::new();
        loop {
            if self.in_call {
                let Some(i) = self.buf.find(CLOSE) else { break };
                let body = self.buf[..i].trim().to_string();
                self.buf.drain(..i + CLOSE.len());
                self.in_call = false;
                out.push(Event::Call(body));
            } else {
                match self.buf.find(OPEN) {
                    Some(i) => {
                        // Skip whatever attributes follow the tag name. The '>'
                        // may not have arrived yet, so wait rather than treating
                        // a split tag as text.
                        let Some(gt) = self.buf[i..].find('>') else {
                            if i > 0 {
                                out.push(Event::Text(self.buf.drain(..i).collect::<String>()));
                            }
                            break;
                        };
                        if i > 0 {
                            out.push(Event::Text(self.buf[..i].to_string()));
                        }
                        self.buf.drain(..i + gt + 1);
                        self.in_call = true;
                    }
                    None => {
                        // Hold back a possible partial open tag at the tail.
                        let keep = partial_tail(&self.buf, OPEN);
                        if self.buf.len() > keep {
                            let text: String = self.buf.drain(..self.buf.len() - keep).collect();
                            out.push(Event::Text(text));
                        }
                        break;
                    }
                }
            }
        }
        out
    }

    /// Flush whatever is left. An unterminated call is emitted as literal text —
    /// never fabricate a tool call from a truncated stream.
    pub fn finish(&mut self) -> Option<Event> {
        if self.buf.is_empty() && !self.in_call {
            return None;
        }
        let mut s = std::mem::take(&mut self.buf);
        if self.in_call {
            s.insert_str(0, "<tool_call>");
            self.in_call = false;
        }
        Some(Event::Text(s))
    }
}

/// Length of the longest suffix of `s` that is a proper prefix of `tag`.
fn partial_tail(s: &str, tag: &str) -> usize {
    (1..tag.len().min(s.len()) + 1)
        .rev()
        .find(|&n| s.is_char_boundary(s.len() - n) && tag.starts_with(&s[s.len() - n..]))
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(chunks: &[&str]) -> Vec<Event> {
        let mut s = Sentinel::default();
        let mut out: Vec<_> = chunks.iter().flat_map(|c| s.push(c)).collect();
        out.extend(s.finish());
        out
    }

    #[test]
    fn split_mid_json() {
        // The exact split measured from the CLI.
        assert_eq!(
            run(&[
                r#"<tool_call>{"name": "get_weather", "arguments": {"city":"#,
                r#" "Osaka", "unit": "c"}}"#,
                "\n</tool_call>",
            ]),
            vec![Event::Call(
                r#"{"name": "get_weather", "arguments": {"city": "Osaka", "unit": "c"}}"#.into()
            )]
        );
    }

    #[test]
    fn tolerates_whitespace_before_close() {
        assert_eq!(run(&["<tool_call>{\"a\":1}  \n </tool_call>"]), vec![Event::Call("{\"a\":1}".into())]);
    }

    #[test]
    fn text_around_calls() {
        assert_eq!(
            run(&["hi <tool_call>{\"a\":1}</tool_call> bye"]),
            vec![Event::Text("hi ".into()), Event::Call("{\"a\":1}".into()), Event::Text(" bye".into())]
        );
    }

    #[test]
    fn parallel_calls() {
        let ev = run(&["<tool_call>{\"a\":1}</tool_call><tool_call>{\"b\":2}</tool_call>"]);
        assert_eq!(ev, vec![Event::Call("{\"a\":1}".into()), Event::Call("{\"b\":2}".into())]);
    }

    #[test]
    fn open_tag_split_across_chunks() {
        // "<tool" must not leak as text while we wait for "_call>".
        assert_eq!(
            run(&["ok <tool", "_call>{\"a\":1}</tool_call>"]),
            vec![Event::Text("ok ".into()), Event::Call("{\"a\":1}".into())]
        );
    }

    #[test]
    fn unterminated_call_stays_text() {
        assert_eq!(run(&["<tool_call>{\"a\":"]), vec![Event::Text("<tool_call>{\"a\":".into())]);
    }

    #[test]
    fn plain_text_streams_through() {
        assert_eq!(run(&["hello ", "world"]), vec![Event::Text("hello ".into()), Event::Text("world".into())]);
    }

    #[test]
    fn multibyte_tail_is_safe() {
        // partial_tail must not slice inside a UTF-8 sequence.
        assert_eq!(run(&["日本語"]), vec![Event::Text("日本語".into())]);
    }
}

#[cfg(test)]
mod attrs {
    use super::*;

    fn drive(chunks: &[&str]) -> Vec<Event> {
        let mut s = Sentinel::default();
        let mut out: Vec<Event> = chunks.iter().flat_map(|c| s.push(c)).collect();
        out.extend(s.finish());
        out
    }

    /// Prior turns are rendered back with an id attribute, so the model emits
    /// that form; requiring the bare tag ended the tool loop silently.
    #[test]
    fn open_tag_with_attributes_parses() {
        let ev = drive(&[r#"<tool_call id="call_1">{"name":"f","arguments":{}}</tool_call>"#]);
        match &ev[..] {
            [Event::Call(b)] => assert_eq!(b.trim(), r#"{"name":"f","arguments":{}}"#),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn attributes_split_across_chunks() {
        let ev = drive(&[r#"<tool_call id="ca"#, r#"ll_9">{"name":"g","#, r#""arguments":{}}</tool_call>"#]);
        match &ev[..] {
            [Event::Call(b)] => assert!(b.contains(r#""name":"g""#), "{b}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn unterminated_tag_still_becomes_text() {
        let ev = drive(&["hello <tool_call id=\"x\""]);
        let joined: String = ev.iter().map(|e| match e { Event::Text(t) => t.clone(), Event::Call(c) => c.clone() }).collect();
        assert!(joined.contains("hello"), "{joined}");
    }
}
