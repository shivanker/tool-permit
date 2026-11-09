//! The tool server's questions, to show next to the agent's answers.
//!
//! A tool server that needs more input before it can finish a request answers
//! with `inputRequests`: its questions. For a `tools/call`, `resources/read` or
//! `prompts/get`, it also gives a `requestState`, and the agent retries the
//! call with `inputResponses` (its answers) and the same `requestState`. For a
//! task, the questions are in the result of `tasks/get`, and the agent answers
//! with `tasks/update` and the task ID.
//!
//! The owner decides on the answer, so the owner should read the question
//! too. The hook sees the tool server's result ([`crate::hook`]), so it
//! remembers the questions here, for a short time, under the agent and the
//! `requestState` or the task ID. A later request with the same agent and
//! state or task ID carries a copy of the question.
//!
//! This is best effort, and it must never block or change a decision:
//!
//! - A question is shown only if tool-permit saw the tool server's answer, so
//!   if nothing matches, the card shows only the agent's answer.
//! - Nothing here fails or waits. A result that cannot be read is ignored.
//! - The memory is bounded. A question expires after [`KEEP`], at most
//!   [`MAX_QUESTIONS`] are kept (the oldest goes first), and a question
//!   longer than [`MAX_BYTES`] is not kept.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::value::RawValue;

use crate::policy::HOOK_METHODS;

/// How long a question is kept.
const KEEP: Duration = Duration::from_secs(3600);

/// How many questions are kept.
const MAX_QUESTIONS: usize = 256;

/// The biggest question that is kept, in bytes of JSON text. With the limit
/// above, the memory never holds more than about 8 MiB.
const MAX_BYTES: usize = 32 * 1024;

/// The method whose result has the questions of a task.
const TASK_METHOD: &str = "tasks/get";

/// What connects a question to the request that answers it.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
enum Handle {
    /// The `requestState` of a call.
    RequestState(String),
    /// The ID of a task.
    Task(String),
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct Key {
    /// The agent that the tool server answered. Another agent can have the
    /// same state or task ID, and must not get this question.
    agent: Option<String>,
    session: Option<String>,
    /// The tool server, for a `requestState`. The gate looks up the question
    /// of a task, and it does not know the tool server.
    server: Option<String>,
    handle: Handle,
}

impl Key {
    fn new(scope: Scope<'_>, handle: Handle) -> Self {
        let server = match handle {
            Handle::RequestState(_) => scope.server.map(str::to_owned),
            Handle::Task(_) => None,
        };
        Self {
            agent: scope.agent.map(str::to_owned),
            session: scope.session.map(str::to_owned),
            server,
            handle,
        }
    }
}

/// Whose question it is. Two tool servers, or two sessions on one tool
/// server, can use the same `requestState`, and must not get each other's
/// question.
#[derive(Clone, Copy, Debug, Default)]
pub struct Scope<'a> {
    pub agent: Option<&'a str>,
    /// The MCP session. Clients that use MCP 2026-07-28 or later have none.
    pub session: Option<&'a str>,
    pub server: Option<&'a str>,
}

struct Entry {
    /// The `inputRequests` of the tool server, as the JSON text it sent.
    question: String,
    stored: Instant,
}

/// The remembered questions. Clones share the same memory.
#[derive(Clone, Default)]
pub struct Questions {
    entries: Arc<Mutex<HashMap<Key, Entry>>>,
}

/// The parts of a tool server's result that tool-permit looks at. Any other
/// part is ignored.
#[derive(Deserialize)]
struct Answer {
    #[serde(rename = "inputRequests")]
    input_requests: Option<Box<RawValue>>,
    #[serde(rename = "requestState")]
    request_state: Option<String>,
    #[serde(rename = "taskId")]
    task_id: Option<String>,
}

impl Questions {
    pub fn new() -> Self {
        Self::default()
    }

    /// Looks at the result of a request, and remembers the questions in it, if
    /// there are any. `scope` says whose request it was, and `method` is the
    /// method of the request. Only the results of the requests that the hook
    /// holds, and of `tasks/get`, can have questions.
    pub fn note_result(&self, scope: Scope<'_>, method: &str, result: &[u8]) {
        self.note_result_at(scope, method, result, Instant::now());
    }

    /// The question for a call that retries with this `requestState`.
    pub fn for_state(&self, scope: Scope<'_>, state: &str) -> Option<String> {
        self.find(
            scope,
            Handle::RequestState(state.to_owned()),
            Instant::now(),
        )
    }

    /// The question for an answer to this task.
    pub fn for_task(&self, scope: Scope<'_>, task_id: &str) -> Option<String> {
        self.find(scope, Handle::Task(task_id.to_owned()), Instant::now())
    }

    fn note_result_at(&self, scope: Scope<'_>, method: &str, result: &[u8], now: Instant) {
        let Ok(answer) = serde_json::from_slice::<Answer>(result) else {
            return;
        };
        let Some(questions) = answer.input_requests else {
            return;
        };
        // The questions are an object. Anything else is not a question.
        if !questions.get().starts_with('{') || questions.get().len() > MAX_BYTES {
            return;
        }
        let handle = if HOOK_METHODS.contains(&method) {
            answer.request_state.map(Handle::RequestState)
        } else if method == TASK_METHOD {
            answer.task_id.map(Handle::Task)
        } else {
            None
        };
        let Some(handle) = handle else {
            return;
        };
        let key = Key::new(scope, handle);
        let entry = Entry {
            question: questions.get().to_owned(),
            stored: now,
        };

        let mut entries = self.entries();
        entries.retain(|_, entry| is_fresh(entry, now));
        if entries.len() >= MAX_QUESTIONS && !entries.contains_key(&key) {
            let oldest = entries
                .iter()
                .min_by_key(|(_, entry)| entry.stored)
                .map(|(key, _)| key.clone());
            if let Some(oldest) = oldest {
                entries.remove(&oldest);
            }
        }
        entries.insert(key, entry);
    }

    fn find(&self, scope: Scope<'_>, handle: Handle, now: Instant) -> Option<String> {
        let key = Key::new(scope, handle);
        let entries = self.entries();
        let entry = entries.get(&key)?;
        is_fresh(entry, now).then(|| entry.question.clone())
    }

    fn entries(&self) -> MutexGuard<'_, HashMap<Key, Entry>> {
        // Nothing here panics while it holds the lock, so ignore the poison
        // flag, as the queue does.
        self.entries.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn is_fresh(entry: &Entry, now: Instant) -> bool {
    now.saturating_duration_since(entry.stored) < KEEP
}

#[cfg(test)]
mod tests {
    use super::*;

    const AGENT: Scope<'static> = Scope {
        agent: Some("inbox-triage"),
        session: None,
        server: None,
    };
    const OTHER_AGENT: Scope<'static> = Scope {
        agent: Some("research-bot"),
        session: None,
        server: None,
    };
    const NO_AGENT: Scope<'static> = Scope {
        agent: None,
        session: None,
        server: None,
    };
    const QUESTIONS: &str =
        r#"{"q1":{"method":"elicitation/create","params":{"message":"Which account?"}}}"#;

    fn input_required(state: &str) -> Vec<u8> {
        format!(
            r#"{{"resultType":"input_required","inputRequests":{QUESTIONS},"requestState":"{state}"}}"#
        )
        .into_bytes()
    }

    fn task_input_required(task_id: &str) -> Vec<u8> {
        format!(
            r#"{{"resultType":"complete","taskId":"{task_id}","status":"input_required","inputRequests":{QUESTIONS}}}"#
        )
        .into_bytes()
    }

    #[test]
    fn the_same_state_on_another_server_or_session_is_another_question() {
        let questions = Questions::new();
        let here = Scope {
            server: Some("gmail"),
            session: Some("s-1"),
            ..AGENT
        };
        questions.note_result(here, "tools/call", &input_required("confirm"));
        assert!(questions.for_state(here, "confirm").is_some());

        let other_server = Scope {
            server: Some("calendar"),
            ..here
        };
        assert_eq!(questions.for_state(other_server, "confirm"), None);
        let other_session = Scope {
            session: Some("s-2"),
            ..here
        };
        assert_eq!(questions.for_state(other_session, "confirm"), None);
    }

    #[test]
    fn a_task_question_does_not_depend_on_the_server() {
        let questions = Questions::new();
        let hook_side = Scope {
            server: Some("gmail"),
            ..AGENT
        };
        questions.note_result(hook_side, "tasks/get", &task_input_required("t"));
        assert!(questions.for_task(AGENT, "t").is_some());
    }

    #[test]
    fn a_question_is_found_by_the_state_that_the_retry_echoes() {
        let questions = Questions::new();
        for method in ["tools/call", "resources/read", "prompts/get"] {
            let state = format!("state-for-{method}");
            questions.note_result(AGENT, method, &input_required(&state));
            // The text is the tool server's, exactly as it sent it.
            assert_eq!(
                questions.for_state(AGENT, &state).as_deref(),
                Some(QUESTIONS),
                "{method}"
            );
        }
        assert_eq!(questions.for_state(AGENT, "another-state"), None);
    }

    #[test]
    fn a_question_is_found_by_the_task_id() {
        let questions = Questions::new();
        questions.note_result(AGENT, "tasks/get", &task_input_required("t-1"));
        assert_eq!(questions.for_task(AGENT, "t-1").as_deref(), Some(QUESTIONS));
        assert_eq!(questions.for_task(AGENT, "t-2"), None);
    }

    #[test]
    fn another_agent_does_not_get_the_question() {
        let questions = Questions::new();
        questions.note_result(AGENT, "tools/call", &input_required("s"));
        questions.note_result(AGENT, "tasks/get", &task_input_required("t"));
        assert_eq!(questions.for_state(OTHER_AGENT, "s"), None);
        assert_eq!(questions.for_task(OTHER_AGENT, "t"), None);
        assert_eq!(questions.for_state(NO_AGENT, "s"), None);
        // An agent with no name has its own, separate, questions.
        questions.note_result(NO_AGENT, "tools/call", &input_required("n"));
        assert!(questions.for_state(NO_AGENT, "n").is_some());
        assert_eq!(questions.for_state(AGENT, "n"), None);
    }

    #[test]
    fn a_state_and_a_task_id_with_the_same_text_are_not_mixed_up() {
        let questions = Questions::new();
        questions.note_result(AGENT, "tools/call", &input_required("same"));
        assert_eq!(questions.for_task(AGENT, "same"), None);
        questions.note_result(AGENT, "tasks/get", &task_input_required("other"));
        assert_eq!(questions.for_state(AGENT, "other"), None);
    }

    #[test]
    fn results_that_ask_nothing_are_ignored() {
        let questions = Questions::new();
        let ignored: [(&str, &[u8]); 14] = [
            ("a result with no questions", br#"{"content":[]}"#),
            ("a state and no questions", br#"{"requestState":"s"}"#),
            ("questions and no state", br#"{"inputRequests":{"q":{}}}"#),
            (
                "questions that are a list",
                br#"{"inputRequests":[1],"requestState":"s"}"#,
            ),
            (
                "questions that are text",
                br#"{"inputRequests":"x","requestState":"s"}"#,
            ),
            (
                "questions that are null",
                br#"{"inputRequests":null,"requestState":"s"}"#,
            ),
            (
                "a state that is a number",
                br#"{"inputRequests":{"q":{}},"requestState":5}"#,
            ),
            ("not JSON", b"not json"),
            ("null", b"null"),
            ("a list", b"[]"),
            ("nothing", b""),
            (
                "not UTF-8",
                b"{\"inputRequests\":{\"q\":\"\xff\"},\"requestState\":\"s\"}",
            ),
            (
                "text after the object",
                br#"{"inputRequests":{"q":{}},"requestState":"s"} x"#,
            ),
            (
                "a task that has no ID",
                br#"{"inputRequests":{"q":{}},"status":"input_required"}"#,
            ),
        ];
        for (what, result) in ignored {
            for method in ["tools/call", "tasks/get"] {
                questions.note_result(AGENT, method, result);
            }
            assert_eq!(questions.entries().len(), 0, "{what}");
        }
    }

    #[test]
    fn only_some_methods_can_have_questions() {
        let questions = Questions::new();
        for method in ["tasks/update", "tasks/cancel", "tools/list", "ping", ""] {
            questions.note_result(AGENT, method, &input_required("s"));
            questions.note_result(AGENT, method, &task_input_required("t"));
        }
        assert_eq!(questions.entries().len(), 0);
        // `tasks/get` gives questions by task ID only, and a call gives them
        // by state only.
        questions.note_result(AGENT, "tasks/get", &input_required("s"));
        questions.note_result(AGENT, "tools/call", &task_input_required("t"));
        assert_eq!(questions.entries().len(), 0);
    }

    #[test]
    fn a_question_expires() {
        let questions = Questions::new();
        let start = Instant::now();
        questions.note_result_at(AGENT, "tools/call", &input_required("s"), start);
        let handle = || Handle::RequestState("s".into());
        let just_before = start + KEEP - Duration::from_secs(1);
        assert!(questions.find(AGENT, handle(), just_before).is_some());
        assert_eq!(questions.find(AGENT, handle(), start + KEEP), None);

        // Old questions go when a new one comes.
        let later = start + KEEP + Duration::from_secs(1);
        questions.note_result_at(AGENT, "tools/call", &input_required("new"), later);
        assert_eq!(questions.entries().len(), 1);
        assert!(questions.find(AGENT, handle(), later).is_none());
    }

    #[test]
    fn the_memory_is_bounded_and_the_oldest_question_goes_first() {
        let questions = Questions::new();
        let start = Instant::now();
        let total = MAX_QUESTIONS + 50;
        for number in 0..total {
            let at = start + Duration::from_millis(number as u64);
            let state = format!("state-{number}");
            questions.note_result_at(AGENT, "tools/call", &input_required(&state), at);
            assert!(questions.entries().len() <= MAX_QUESTIONS);
        }
        assert_eq!(questions.entries().len(), MAX_QUESTIONS);
        let now = start + Duration::from_secs(1);
        let find = |number: usize| {
            let handle = Handle::RequestState(format!("state-{number}"));
            questions.find(AGENT, handle, now)
        };
        assert_eq!(find(0), None, "the oldest is gone");
        assert_eq!(find(49), None);
        assert!(find(50).is_some());
        assert!(find(total - 1).is_some(), "the newest is kept");
    }

    #[test]
    fn a_question_for_the_same_key_replaces_the_old_one() {
        let questions = Questions::new();
        let first =
            br#"{"resultType":"input_required","inputRequests":{"a":{}},"requestState":"s"}"#;
        let second =
            br#"{"resultType":"input_required","inputRequests":{"b":{}},"requestState":"s"}"#;
        questions.note_result(AGENT, "tools/call", first);
        questions.note_result(AGENT, "tools/call", second);
        assert_eq!(questions.entries().len(), 1);
        assert_eq!(
            questions.for_state(AGENT, "s").as_deref(),
            Some(r#"{"b":{}}"#)
        );
    }

    #[test]
    fn a_full_memory_still_updates_a_question_that_it_has() {
        let questions = Questions::new();
        for number in 0..MAX_QUESTIONS {
            let state = format!("state-{number}");
            questions.note_result(AGENT, "tools/call", &input_required(&state));
        }
        // The same key again: no question is dropped to make room.
        questions.note_result(AGENT, "tools/call", &input_required("state-0"));
        assert_eq!(questions.entries().len(), MAX_QUESTIONS);
        for number in 0..MAX_QUESTIONS {
            let state = format!("state-{number}");
            assert!(questions.for_state(AGENT, &state).is_some(), "{state}");
        }
    }

    #[test]
    fn a_question_that_is_too_big_is_not_kept() {
        let questions = Questions::new();
        let big = "x".repeat(MAX_BYTES);
        let result = format!(r#"{{"inputRequests":{{"q":"{big}"}},"requestState":"s"}}"#);
        questions.note_result(AGENT, "tools/call", result.as_bytes());
        assert_eq!(questions.for_state(AGENT, "s"), None);

        // One that fits is kept.
        let small = "x".repeat(MAX_BYTES - 100);
        let result = format!(r#"{{"inputRequests":{{"q":"{small}"}},"requestState":"s"}}"#);
        questions.note_result(AGENT, "tools/call", result.as_bytes());
        assert!(questions.for_state(AGENT, "s").is_some());
    }

    #[test]
    fn clones_share_the_memory() {
        let questions = Questions::new();
        let other = questions.clone();
        questions.note_result(AGENT, "tools/call", &input_required("s"));
        assert!(other.for_state(AGENT, "s").is_some());
    }
}
