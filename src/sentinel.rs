//! Incremental parser for <tool_call>{...}</tool_call> sentinels in a token stream.
//!
//! The model emits tool calls as text, split arbitrarily across deltas
//! (measured: `<tool_call>{"name": "get_weather", "arguments": {"city":` /
//! ` "Osaka", "unit": "c"}}\n</tool_call>`), so we buffer from the open tag
//! until the close tag before deciding text-vs-call.

const OPEN: &str = "<tool_call>";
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
                        if i > 0 {
                            out.push(Event::Text(self.buf[..i].to_string()));
                        }
                        self.buf.drain(..i + OPEN.len());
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
            s.insert_str(0, OPEN);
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
