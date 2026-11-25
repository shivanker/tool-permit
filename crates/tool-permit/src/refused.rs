//! What tool-permit keeps of a message that a rule refused.
//!
//! A refusal by a rule goes in the history, but it makes no card and sends no
//! notification, and a message can be 2 MiB. So that refused messages cannot
//! fill the memory or the disk, the record keeps only a little of each part
//! that comes from outside, and says how big a cut part was. Nothing cut is
//! stored where it could pass for the whole.
//!
//! Only these records are shortened. A request that waits for the owner, and
//! one that a rule allows, are kept whole: the owner sees everything that they
//! approve, and the history shows everything that reached a tool server.

use serde_json::Value;

use crate::queue::{Action, Call, Correlation, Extra};

/// How much is kept of the contents: the params of a request or notification,
/// or the result or error of a reply.
const KEEP_CONTENTS: usize = 4 * 1024;
/// How much is kept of a JSON-RPC `id`.
const KEEP_ID: usize = 256;
/// How much is kept of the name of an unknown entry, and of its value.
const KEEP_EXTRA_NAME: usize = 128;
const KEEP_EXTRA_VALUE: usize = 256;
/// How much room the unknown entries have together, as JSON. The entries that
/// do not fit are counted, not kept. Every shortened entry fits by itself.
const KEEP_EXTRAS: usize = 3 * 1024;
/// How much memory the parsed arguments of a call may take, for the call to
/// be kept as it is (see [`weight`]).
const KEEP_PARSED: usize = 2 * KEEP_CONTENTS;
/// A longer tool, prompt or server name is left out.
const MAX_NAME: usize = 256;
/// A longer session ID is left out.
const MAX_SESSION: usize = 1024;
/// A longer question of the tool server is left out.
const MAX_QUESTION: usize = 1024;

/// The call as the record of a refusal keeps it: under 16 KiB, whatever it
/// holds. A part that is cut becomes a new string, because a string that is
/// only truncated keeps the memory of the whole.
pub(crate) fn shorten(call: Call) -> Call {
    // Name every field, so that a new one cannot be forgotten here.
    let Call {
        agent, // From the API key, which the owner made.
        server,
        action,
        correlation,
        question,
    } = call;
    Call {
        agent,
        server: server.filter(|server| server.len() <= MAX_NAME),
        action: shorten_action(action),
        correlation: correlation.map(|Correlation { session, started }| Correlation {
            session: short_session(session),
            started,
        }),
        question: question.filter(|question| question.len() <= MAX_QUESTION),
    }
}

fn shorten_action(action: Action) -> Action {
    match action {
        // The gate sets `method` only to a method name of at most 128 bytes,
        // or to a key of its own, and `part` to `result` or `error`.
        Action::Message {
            method,
            params,
            extras,
            id,
            part,
            session,
            params_size: _,
            id_size: _,
            extras_omitted: _,
        } => {
            let (params, params_size) = start_of_option(params, KEEP_CONTENTS);
            let (id, id_size) = start_of_option(id, KEEP_ID);
            let (extras, extras_omitted) = shorten_extras(extras);
            Action::Message {
                method,
                params,
                extras,
                id,
                part,
                session: short_session(session),
                params_size,
                id_size,
                extras_omitted,
            }
        }
        call @ (Action::CallTool { .. }
        | Action::ReadResource { .. }
        | Action::GetPrompt { .. }) => shorten_hook_call(call),
        shortened @ Action::ShortenedCall { .. } => shortened,
    }
}

/// A call of the hook with small params stays as it is. A bigger one becomes a
/// [`Action::ShortenedCall`], with the start of its params as text. Cutting the
/// arguments or a URI in place would show a value that the agent did not send.
fn shorten_hook_call(call: Action) -> Action {
    let string = |text: &str| Value::from(text).to_string();
    let object = |value: &Value| (!value.is_null()).then(|| value.to_string());
    let (method, name, own, answers, state) = match &call {
        Action::CallTool {
            name,
            arguments,
            input_responses,
            request_state,
        } => (
            "tools/call",
            Some(name),
            [
                ("name", Some(string(name))),
                ("arguments", object(arguments)),
            ],
            input_responses,
            request_state,
        ),
        Action::ReadResource {
            uri,
            input_responses,
            request_state,
        } => (
            "resources/read",
            None,
            [("uri", Some(string(uri))), ("arguments", None)],
            input_responses,
            request_state,
        ),
        Action::GetPrompt {
            name,
            arguments,
            input_responses,
            request_state,
        } => (
            "prompts/get",
            Some(name),
            [
                ("name", Some(string(name))),
                ("arguments", object(arguments)),
            ],
            input_responses,
            request_state,
        ),
        Action::Message { .. } | Action::ShortenedCall { .. } => return call,
    };
    // The params as JSON text, with the names that MCP uses. `inputResponses`
    // goes in exactly as it would be stored: parsed and written again, text
    // with much space in it would seem small.
    let rest = [
        ("inputResponses", answers.clone()),
        ("requestState", state.as_deref().map(string)),
    ];
    let fields: Vec<String> = own
        .into_iter()
        .chain(rest)
        .filter_map(|(key, value)| Some(format!(r#""{key}":{}"#, value?)))
        .collect();
    let params = format!("{{{}}}", fields.join(","));
    // The arguments are kept as a parsed value, which can take much more
    // memory than its text: `[0,0,0]` is 2 bytes for each number as text,
    // and 32 bytes or more as a value.
    let parsed = match &call {
        Action::CallTool { arguments, .. } | Action::GetPrompt { arguments, .. } => {
            weight(arguments)
        }
        _ => 0,
    };
    if params.len() <= KEEP_CONTENTS && parsed <= KEEP_PARSED {
        return call;
    }
    Action::ShortenedCall {
        method: method.to_owned(),
        name: name.filter(|name| name.len() <= MAX_NAME).cloned(),
        params_size: size(params.len()),
        params: start(&params, KEEP_CONTENTS),
    }
}

/// About how much memory a parsed JSON value takes, in bytes: never less
/// than it really takes, and often more. Small values are the costly ones.
/// A list has room for up to twice its entries, and for four at least. A
/// mapping is a B-tree, whose nodes each have room for eleven entries and
/// can be half empty, so even a mapping with one entry takes a whole node.
fn weight(value: &Value) -> usize {
    const NODE: usize = size_of::<Value>();
    /// A B-tree node: eleven keys and values, and the links to other nodes.
    const TREE_NODE: usize = 11 * (size_of::<String>() + NODE) + 128;
    NODE + match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => 0,
        Value::String(text) => text.len(),
        Value::Array(items) if items.is_empty() => 0,
        Value::Array(items) => {
            let room = items.len().next_power_of_two().max(4);
            room * NODE + items.iter().map(weight).sum::<usize>()
        }
        Value::Object(entries) if entries.is_empty() => 0,
        Value::Object(entries) => {
            // One node holds up to eleven entries. More entries take
            // leaves that can be half empty, and the nodes above them.
            let nodes = match entries.len() {
                ..=11 => 1,
                more => more.div_ceil(5) + more / 25 + 1,
            };
            let contents = entries.iter().map(|(key, value)| key.len() + weight(value));
            nodes * TREE_NODE + contents.sum::<usize>()
        }
    }
}

/// The first unknown entries, each cut short, and how many are left out.
fn shorten_extras(extras: Vec<Extra>) -> (Vec<Extra>, u64) {
    let total = extras.len();
    let mut room = KEEP_EXTRAS;
    // A new list: it must not keep the memory of the long one.
    let mut kept = Vec::new();
    for extra in extras {
        let extra = shorten_extra(extra);
        let json = serde_json::to_string(&extra).map_or(usize::MAX, |json| json.len());
        let Some(left) = room.checked_sub(json) else {
            break;
        };
        room = left;
        kept.push(extra);
    }
    let omitted = size(total - kept.len());
    (kept, omitted)
}

fn shorten_extra(extra: Extra) -> Extra {
    if extra.name.len() <= KEEP_EXTRA_NAME && extra.value.len() <= KEEP_EXTRA_VALUE {
        return extra;
    }
    Extra {
        place: extra.place,
        full_size: Some(size(extra.name.len() + extra.value.len())),
        name: start(&extra.name, KEEP_EXTRA_NAME),
        value: start(&extra.value, KEEP_EXTRA_VALUE),
    }
}

/// The start of `text`, and the size of the whole text if something was cut.
fn start_of_option(text: Option<String>, max: usize) -> (Option<String>, Option<u64>) {
    match text {
        Some(text) if text.len() > max => (Some(start(&text, max)), Some(size(text.len()))),
        text => (text, None),
    }
}

/// A copy of the first `max` bytes of `text`, or of fewer, so that no
/// character is split.
fn start(text: &str, max: usize) -> String {
    text[..text.floor_char_boundary(max)].to_owned()
}

fn short_session(session: Option<String>) -> Option<String> {
    session.filter(|session| session.len() <= MAX_SESSION)
}

fn size(bytes: usize) -> u64 {
    u64::try_from(bytes).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::queue::Place;

    /// The most that the record of a refusal can take, as `docs/trust.md`
    /// says.
    const BOUND: usize = 16 * 1024;
    const MIB: usize = 1024 * 1024;

    fn message(params: Option<String>, id: Option<String>, extras: Vec<Extra>) -> Action {
        Action::Message {
            method: "no/such-method".into(),
            params,
            extras,
            id,
            part: None,
            session: Some("session-1".into()),
            params_size: None,
            id_size: None,
            extras_omitted: 0,
        }
    }

    fn extra(name: &str, value: &str) -> Extra {
        Extra {
            place: Place::Meta,
            name: name.into(),
            value: value.into(),
            full_size: None,
        }
    }

    fn call(action: Action) -> Call {
        Call {
            agent: Some("inbox-triage".into()),
            server: Some("gmail".into()),
            action,
            correlation: Some(Correlation {
                session: Some("session-1".into()),
                started: "t1".into(),
            }),
            question: Some(r#"{"q":{}}"#.into()),
        }
    }

    /// The size of everything that the store writes for a call.
    fn stored_bytes(call: &Call) -> usize {
        let texts = [
            &call.agent,
            &call.server,
            &call.question,
            &call.correlation.as_ref().and_then(|c| c.session.clone()),
        ];
        serde_json::to_string(&call.action).unwrap().len()
            + texts
                .iter()
                .filter_map(|t| t.as_ref())
                .map(String::len)
                .sum::<usize>()
    }

    #[test]
    fn a_small_message_and_small_calls_are_kept_whole() {
        let actions = [
            message(
                Some(r#"{"taskId":"t"}"#.into()),
                Some("7".into()),
                vec![extra("x-key", r#""v""#)],
            ),
            // Exactly at the limits.
            message(
                Some("p".repeat(KEEP_CONTENTS)),
                Some("i".repeat(KEEP_ID)),
                vec![extra(
                    &"n".repeat(KEEP_EXTRA_NAME),
                    &"v".repeat(KEEP_EXTRA_VALUE),
                )],
            ),
            Action::CallTool {
                name: "send_email".into(),
                arguments: json!({"to": "a@example.com"}),
                input_responses: Some(r#"{"q":{}}"#.into()),
                request_state: Some("state".into()),
            },
            Action::ReadResource {
                uri: "mem://a".into(),
                input_responses: None,
                request_state: None,
            },
            Action::GetPrompt {
                name: "summary".into(),
                arguments: Value::Null,
                input_responses: None,
                request_state: None,
            },
        ];
        for action in actions {
            let whole = call(action);
            assert_eq!(shorten(whole.clone()), whole);
        }
    }

    #[test]
    fn a_long_message_keeps_its_start_and_says_how_big_it_was() {
        let params = format!(r#"{{"data":"{}"}}"#, "a".repeat(2 * MIB));
        let id = format!(r#""{}""#, "b".repeat(MIB));
        let long = extra("x-key", &"c".repeat(MIB));
        let short = extra("x-short", "1");
        let action = message(
            Some(params.clone()),
            Some(id.clone()),
            vec![long, short.clone()],
        );

        let Action::Message {
            method,
            params: kept,
            id: kept_id,
            extras,
            session,
            params_size,
            id_size,
            extras_omitted,
            ..
        } = shorten(call(action)).action
        else {
            panic!("expected a message");
        };
        assert_eq!(method, "no/such-method");
        assert_eq!(kept.as_deref(), Some(&params[..KEEP_CONTENTS]));
        assert_eq!(params_size, Some(size(params.len())));
        assert_eq!(kept_id.as_deref(), Some(&id[..KEEP_ID]));
        assert_eq!(id_size, Some(size(id.len())));
        let cut = Extra {
            full_size: Some(size("x-key".len() + MIB)),
            ..extra("x-key", &"c".repeat(KEEP_EXTRA_VALUE))
        };
        assert_eq!(extras, [cut, short]);
        assert_eq!(extras_omitted, 0);
        assert_eq!(session.as_deref(), Some("session-1"));
    }

    #[test]
    fn the_cut_never_splits_a_character() {
        // A character of two, three and four bytes, at each place where it
        // lies across the limit.
        for wide in ["é", "€", "😀"] {
            for before in 1..wide.len() {
                let at = |limit: usize| {
                    let ascii = "a".repeat(limit - before);
                    (format!("{ascii}{wide}tail"), ascii)
                };
                let (params, params_start) = at(KEEP_CONTENTS);
                let (id, id_start) = at(KEEP_ID);
                let (name, name_start) = at(KEEP_EXTRA_NAME);
                let (value, value_start) = at(KEEP_EXTRA_VALUE);
                let action = message(Some(params.clone()), Some(id), vec![extra(&name, &value)]);

                let Action::Message {
                    params: kept,
                    id,
                    extras,
                    params_size,
                    ..
                } = shorten(call(action)).action
                else {
                    panic!("expected a message");
                };
                assert_eq!(kept, Some(params_start), "{wide} {before}");
                assert_eq!(params_size, Some(size(params.len())));
                assert_eq!(id, Some(id_start));
                assert_eq!(extras[0].name, name_start);
                assert_eq!(extras[0].value, value_start);
            }
        }
        // A character that ends exactly at the limit stays.
        let whole = format!("{}é", "a".repeat(KEEP_CONTENTS - 2));
        assert_eq!(start(&format!("{whole}tail"), KEEP_CONTENTS), whole);
    }

    #[test]
    fn the_record_is_small_when_every_part_is_huge() {
        // Characters that take the most room as JSON.
        let quotes = "\"".repeat(MIB);
        let controls = "\u{1}".repeat(MIB);
        // Many entries, long ones first, and many small ones.
        let mut extras = vec![extra(&controls, &quotes)];
        extras.extend((0..100_000).map(|n| extra(&format!("k{n}"), "1")));
        let total = extras.len();
        let action = Action::Message {
            method: "m".repeat(128),
            params: Some(quotes.clone()),
            extras,
            id: Some(quotes.clone()),
            part: Some("result".into()),
            // The longest session ID that is kept.
            session: Some("\"".repeat(MAX_SESSION)),
            params_size: None,
            id_size: None,
            extras_omitted: 0,
        };
        let huge = Call {
            server: Some("s".repeat(MIB)),
            question: Some("q".repeat(MAX_QUESTION)),
            correlation: None,
            ..call(action)
        };

        let kept = shorten(huge);
        assert!(stored_bytes(&kept) < BOUND, "{}", stored_bytes(&kept));
        assert_eq!(kept.server, None);
        let Action::Message {
            params: Some(params),
            id: Some(id),
            extras,
            extras_omitted,
            ..
        } = kept.action
        else {
            panic!("expected a message with params and an id");
        };
        assert!(!extras.is_empty());
        assert!(serde_json::to_string(&extras).unwrap().len() <= KEEP_EXTRAS + extras.len() + 1);
        assert_eq!(extras_omitted, size(total - extras.len()));
        // The memory of the long parts is gone, too.
        assert!(params.capacity() <= KEEP_CONTENTS);
        assert!(id.capacity() <= KEEP_ID);
        assert!(extras.capacity() < 200, "{}", extras.capacity());
        for extra in &extras {
            assert!(extra.name.capacity() <= KEEP_EXTRA_NAME);
            assert!(extra.value.capacity() <= KEEP_EXTRA_VALUE);
        }
    }

    #[test]
    fn a_call_whose_arguments_take_much_memory_is_shortened_too() {
        // As text, these arguments are under the limit. As a parsed value,
        // each `0` takes 32 bytes or more.
        let zeros = json!(vec![0; 1500]);
        let nested = json!(vec![json!([]); 1200]);
        let keys: serde_json::Map<String, Value> =
            (0..400).map(|n| (format!("k{n}"), json!(0))).collect();
        // Eighty mappings of one entry, each inside the one before: 481
        // bytes of text, and measured at 50,640 bytes of memory.
        let mut deep = json!(0);
        for _ in 0..80 {
            deep = json!({"a": deep});
        }
        assert_eq!(deep.to_string().len(), 481);
        assert!(weight(&deep) >= 50_640, "{}", weight(&deep));
        for arguments in [zeros, nested, Value::Object(keys), deep] {
            let text = arguments.to_string();
            assert!(text.len() < KEEP_CONTENTS, "{}", text.len());
            assert!(weight(&arguments) > KEEP_PARSED);
            let small_text = Action::CallTool {
                name: "send_email".into(),
                arguments: arguments.clone(),
                input_responses: None,
                request_state: None,
            };
            let Action::ShortenedCall {
                params,
                params_size,
                ..
            } = shorten(call(small_text)).action
            else {
                panic!("expected a shortened call");
            };
            // Nothing is cut: the params are text now, not a parsed value.
            assert_eq!(
                params,
                format!(r#"{{"name":"send_email","arguments":{text}}}"#)
            );
            assert_eq!(params_size, size(params.len()));
            let prompt = Action::GetPrompt {
                name: "summary".into(),
                arguments,
                input_responses: None,
                request_state: None,
            };
            let kept = shorten(call(prompt)).action;
            assert!(matches!(kept, Action::ShortenedCall { .. }));
        }

        // An ordinary call near the text limit stays as it is.
        let email = Action::CallTool {
            name: "send_email".into(),
            arguments: json!({"to": "a@example.com", "subject": "s", "body": "b".repeat(3900)}),
            input_responses: None,
            request_state: None,
        };
        let whole = call(email);
        assert_eq!(shorten(whole.clone()), whole);
    }

    #[test]
    fn a_long_session_id_server_name_or_question_is_left_out() {
        let long_session = "s".repeat(MAX_SESSION + 1);
        let mut action = message(None, None, vec![]);
        if let Action::Message { session, .. } = &mut action {
            *session = Some(long_session.clone());
        }
        let long = Call {
            server: Some("s".repeat(MAX_NAME + 1)),
            question: Some("q".repeat(MAX_QUESTION + 1)),
            correlation: Some(Correlation {
                session: Some(long_session),
                started: "t1".into(),
            }),
            ..call(action)
        };

        let kept = shorten(long);
        assert_eq!((kept.server, kept.question), (None, None));
        assert_eq!(kept.correlation.unwrap().session, None);
        assert!(matches!(kept.action, Action::Message { session: None, .. }));
    }

    #[test]
    fn a_big_call_keeps_only_the_start_of_its_params_as_text() {
        let long = "a".repeat(2 * MIB);
        let tool = |name: &str, arguments, input_responses, request_state| Action::CallTool {
            name: name.into(),
            arguments,
            input_responses,
            request_state,
        };
        // Text that would be small if it were parsed and written again.
        let spaces = format!(r#"{{"q":1,{}"r":2}}"#, " ".repeat(MIB));
        let repeated = format!(r#"{{"q":"{long}","q":1}}"#);
        let cases = [
            (
                tool("send_email", json!({ "body": long }), None, None),
                "tools/call",
                Some("send_email"),
                format!(r#"{{"name":"send_email","arguments":{{"body":"{long}"}}}}"#),
            ),
            (
                Action::ReadResource {
                    uri: long.clone(),
                    input_responses: None,
                    request_state: None,
                },
                "resources/read",
                None,
                format!(r#"{{"uri":"{long}"}}"#),
            ),
            (
                Action::GetPrompt {
                    name: "summary".into(),
                    arguments: json!({ "topic": long }),
                    input_responses: None,
                    request_state: None,
                },
                "prompts/get",
                Some("summary"),
                format!(r#"{{"name":"summary","arguments":{{"topic":"{long}"}}}}"#),
            ),
            (
                tool("t", Value::Null, Some(spaces.clone()), None),
                "tools/call",
                Some("t"),
                format!(r#"{{"name":"t","inputResponses":{spaces}}}"#),
            ),
            (
                tool("t", Value::Null, Some(repeated.clone()), None),
                "tools/call",
                Some("t"),
                format!(r#"{{"name":"t","inputResponses":{repeated}}}"#),
            ),
            (
                tool("t", Value::Null, None, Some(long.clone())),
                "tools/call",
                Some("t"),
                format!(r#"{{"name":"t","requestState":"{long}"}}"#),
            ),
            // A name that is too long to keep whole is not kept as a name.
            (
                tool(&long, Value::Null, None, None),
                "tools/call",
                None,
                format!(r#"{{"name":"{long}"}}"#),
            ),
        ];
        for (action, method, name, whole) in cases {
            let kept = shorten(call(action));
            assert!(stored_bytes(&kept) < BOUND, "{method}");
            let Action::ShortenedCall {
                method: kept_method,
                name: kept_name,
                params,
                params_size,
            } = kept.action
            else {
                panic!("{method}: expected a shortened call");
            };
            assert_eq!(kept_method, method);
            assert_eq!(kept_name.as_deref(), name);
            assert_eq!(params, whole[..KEEP_CONTENTS]);
            assert_eq!(params_size, size(whole.len()));
            assert!(params.capacity() <= KEEP_CONTENTS);
        }
    }
}
