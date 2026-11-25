//! Checks the agentgateway config of a deployment against the one that ships
//! with tool-permit (`deploy/agentgateway/config.yaml`).
//!
//! tool-permit sees a message only if the gateway sends it. The gate
//! (`extAuthz`) reads every message, and it leaves tool calls, resource
//! reads and prompt requests to the hook (`mcpGuardrails`). So with the hook
//! block missing, tool calls run with no card; with the gate block missing,
//! every other message does. A deployment has its own copy of the config,
//! which the owner edits by hand to add agent keys and tool servers, and
//! nothing else notices a block that such an edit loses.
//!
//! [`problems`] compares the `mcp.policies` of a config with the shipped
//! ones. These may differ:
//!
//! - the agent keys (`apiKey.keys`);
//! - the numbers of the rate limit (`localRateLimit`);
//! - the address of tool-permit (`host`, of the gate and of the hook);
//! - the timeouts of the gate and of the hook, and the session lifetime
//!   (`config.mcp.sessionTtl`), which must be longer than the maximum wait.
//!
//! Everything else under `mcp.policies` must be the same. The check does not
//! read the rest of the file: the tool servers (`targets`) are the owner's,
//! and another listener or route that the owner adds is not checked.
//!
//! [`Watch`] runs the check on the file of a running deployment. While the
//! file fails, the gate and the hook refuse everything (see [`crate::gate`]
//! and [`crate::hook`]).
//!
//! This guards against a mistake of the owner, not against an attacker: who
//! can write the gateway config can also turn tool-permit off.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use serde_json::Value;
use tracing::{info, warn};

use crate::gate::{REPEATED_KEY, Strict};
use crate::hook::DO_NOT_RETRY;

/// The config that ships with this tool-permit.
pub const SHIPPED: &str = include_str!("../../../deploy/agentgateway/config.yaml");

/// Says what is wrong with a gateway config: one sentence for each problem.
/// An empty list means that the config passes.
///
/// A problem names the place in the file and what the shipped config has
/// there. It never repeats a value from the checked file, so the problems
/// are safe to log and to show.
pub fn problems(config: &str, max_wait: Duration) -> Vec<String> {
    let shipped = parse(SHIPPED).expect("the shipped gateway config is valid YAML");
    let config = match parse(config) {
        Ok(config) => config,
        Err(problem) => return vec![problem],
    };
    let mut problems = Vec::new();

    let session_ttl = &config["config"]["mcp"]["sessionTtl"];
    check_timeout(
        session_ttl,
        "config.mcp.sessionTtl",
        max_wait,
        &mut problems,
    );

    let mut expected = shipped["mcp"]["policies"].clone();
    let mut actual = config["mcp"]["policies"].clone();
    if !actual.is_object() {
        problems.push(
            "`mcp.policies` is missing, so the gateway sends nothing to tool-permit".to_owned(),
        );
        return problems;
    }
    for policies in [&mut expected, &mut actual] {
        remove(policies, &["apiKey", "keys"]);
        for limit in entries(policies, &["localRateLimit"]) {
            for number in ["maxTokens", "tokensPerFill", "fillInterval"] {
                remove(limit, &[number]);
            }
        }
    }

    // The two services of tool-permit. Each has an address, which may
    // differ, and a timeout, which must outlast the maximum wait.
    let processors = ["mcpGuardrails", "processors"];
    if let Some(gate) = find(&mut actual, &["extAuthz"]).filter(|gate| gate.is_object()) {
        check_service(gate, "mcp.policies.extAuthz", max_wait, &mut problems);
    }
    for (index, hook) in entries(&mut actual, &processors).iter_mut().enumerate() {
        if hook.is_object() {
            let at = format!("mcp.policies.mcpGuardrails.processors[{index}]");
            check_service(hook, &at, max_wait, &mut problems);
        }
    }
    if let Some(gate) = find(&mut expected, &["extAuthz"]) {
        remove_service(gate);
    }
    for hook in entries(&mut expected, &processors) {
        remove_service(hook);
    }

    compare(&expected, &actual, "mcp.policies", &mut problems);
    problems
}

/// Reads YAML into a JSON value. The error has the place of the problem, and
/// no text from the file.
///
/// A key that is written twice is an error. Otherwise this reader would keep
/// the last one, and the gateway's reader could keep the first: the file
/// would pass the check with policies that the gateway does not use.
fn parse(text: &str) -> Result<Value, String> {
    match serde_yaml_ng::from_str::<Strict>(text) {
        Ok(Strict(value)) if value.is_object() => Ok(value),
        Ok(_) => Err("it is not a YAML mapping".to_owned()),
        Err(error) => {
            // The text of the error can repeat the file, so it is not shown.
            // `Strict` gives the one error that is known to be safe.
            let what = if error.to_string().contains(REPEATED_KEY) {
                "it has the same key twice in one mapping"
            } else {
                "it is not YAML that tool-permit can read"
            };
            Err(match error.location() {
                Some(place) => {
                    format!("{what} (line {}, column {})", place.line(), place.column())
                }
                None => what.to_owned(),
            })
        }
    }
}

/// The value at `path`, if every step of the path is a mapping that has the
/// key. Unlike `value[key]`, this never adds a key.
fn find<'a>(value: &'a mut Value, path: &[&str]) -> Option<&'a mut Value> {
    let mut value = value;
    for step in path {
        value = value.as_object_mut()?.get_mut(*step)?;
    }
    Some(value)
}

/// The entries of the list at `path`. No entries if there is no list: the
/// comparison reports that.
fn entries<'a>(value: &'a mut Value, path: &[&str]) -> &'a mut [Value] {
    match find(value, path).and_then(Value::as_array_mut) {
        Some(list) => list,
        None => &mut [],
    }
}

/// Removes the value at `path`, if there is one.
fn remove(value: &mut Value, path: &[&str]) {
    let Some((last, steps)) = path.split_last() else {
        return;
    };
    if let Some(map) = find(value, steps).and_then(Value::as_object_mut) {
        map.remove(*last);
    }
}

const TIMEOUT: [&str; 3] = ["policies", "http", "requestTimeout"];

/// Checks the address and the timeout of the gate or the hook, then removes
/// them, so that the comparison skips them.
fn check_service(service: &mut Value, at: &str, max_wait: Duration, problems: &mut Vec<String>) {
    if !service["host"]
        .as_str()
        .is_some_and(|host| !host.is_empty())
    {
        problems.push(format!(
            "`{at}.host` is missing: it must be the address of tool-permit"
        ));
    }
    let timeout = &service["policies"]["http"]["requestTimeout"];
    check_timeout(
        timeout,
        &format!("{at}.{}", TIMEOUT.join(".")),
        max_wait,
        problems,
    );
    remove_service(service);
}

fn remove_service(service: &mut Value) {
    remove(service, &["host"]);
    remove(service, &TIMEOUT);
}

/// A timeout of the gateway must be longer than the maximum wait. Otherwise
/// the gateway gives up on a held call before the owner has had the time to
/// decide.
fn check_timeout(value: &Value, at: &str, max_wait: Duration, problems: &mut Vec<String>) {
    let longer = value
        .as_str()
        .and_then(|text| humantime::parse_duration(text).ok())
        .is_some_and(|timeout| timeout > max_wait);
    if !longer {
        problems.push(format!(
            "`{at}` must be a time longer than the maximum wait ({})",
            humantime::format_duration(max_wait)
        ));
    }
}

/// Lists the differences between the shipped policies and the checked ones.
fn compare(expected: &Value, actual: &Value, at: &str, problems: &mut Vec<String>) {
    match (expected, actual) {
        (Value::Object(expected), Value::Object(actual)) => {
            for (key, expected) in expected {
                let at = format!("{at}.{}", shown_key(key));
                match actual.get(key) {
                    Some(actual) => compare(expected, actual, &at, problems),
                    None => problems.push(format!("`{at}` is missing")),
                }
            }
            for key in actual.keys().filter(|key| !expected.contains_key(*key)) {
                problems.push(format!(
                    "`{at}.{}` is not in the shipped config",
                    shown_key(key)
                ));
            }
        }
        (Value::Array(expected), Value::Array(actual)) if expected.len() == actual.len() => {
            for (index, (expected, actual)) in expected.iter().zip(actual).enumerate() {
                compare(expected, actual, &format!("{at}[{index}]"), problems);
            }
        }
        (Value::Array(expected), Value::Array(actual)) => problems.push(format!(
            "`{at}` has {} entries, and the shipped config has {}",
            actual.len(),
            expected.len()
        )),
        _ if expected == actual => {}
        // A single value of the shipped config is short, and it is no secret.
        (Value::Object(_) | Value::Array(_), _) => {
            problems.push(format!("`{at}` differs from the shipped config"));
        }
        _ => problems.push(format!(
            "`{at}` differs from the shipped config, which has {expected}"
        )),
    }
}

/// A key as it is written in a path: quoted if it is more than a plain name.
fn shown_key(key: &str) -> String {
    if !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        key.to_owned()
    } else {
        format!("{key:?}")
    }
}

/// How long tool-permit keeps refusing after the file changed, when the new
/// file passes. agentgateway loads a changed file a quarter of a second after
/// the last write. Until then it still runs the old one, which can be the
/// one without the hook, while tool-permit already reads the repaired one.
pub const SETTLE: Duration = Duration::from_secs(5);

/// The gateway config file of a running deployment.
///
/// Each call reads the file again. The gate and the hook ask before each
/// message, so an edit that breaks the config stops the traffic with the
/// next message. An edit that repairs it lets the traffic through again
/// without a restart, [`SETTLE`] after the edit. agentgateway reloads the
/// same file when it changes.
#[derive(Clone)]
pub struct Watch {
    inner: Arc<Inner>,
}

struct Inner {
    path: PathBuf,
    max_wait: Duration,
    settle: Duration,
    /// What the last check found. The file is parsed again, and the log
    /// gets a line, only when the file changes.
    last: Mutex<Option<Seen>>,
}

struct Seen {
    /// The text of the file and the time of its last write, or `None` if
    /// the file could not be read.
    file: Option<(String, Option<SystemTime>)>,
    problems: Arc<[String]>,
    /// When tool-permit first saw this version of the file.
    since: Instant,
}

/// What a [`Watch`] found.
pub enum State {
    /// The file passes, and the gateway has had the time to load it.
    Passes,
    /// The file passes, but it changed less than [`SETTLE`] ago, or
    /// tool-permit started less than that ago. The time is what is left.
    Settling(Duration),
    /// The file fails, with these problems.
    Fails(Arc<[String]>),
}

impl Watch {
    pub fn new(path: impl Into<PathBuf>, max_wait: Duration) -> Self {
        Self::with_settle(path, max_wait, SETTLE)
    }

    /// A watch that waits `settle` after a change instead of [`SETTLE`].
    pub fn with_settle(path: impl Into<PathBuf>, max_wait: Duration, settle: Duration) -> Self {
        Self {
            inner: Arc::new(Inner {
                path: path.into(),
                max_wait,
                settle,
                last: Mutex::new(None),
            }),
        }
    }

    pub fn path(&self) -> &Path {
        &self.inner.path
    }

    /// Reads the file, and says whether messages may pass now. A file that
    /// cannot be read fails.
    ///
    /// Every change of the file starts the wait again, also a change from
    /// one file that passes to another: tool-permit does not see the
    /// versions between two messages, and one of them may have failed.
    ///
    /// This reads a small local file without `spawn_blocking`: that takes
    /// microseconds, and it keeps the check and the decision in one step.
    pub fn state(&self) -> State {
        let path = &self.inner.path;
        // The error kind only: no text from the file, and no error text
        // that could hold some.
        let file = std::fs::read_to_string(path)
            .map(|text| {
                let written = std::fs::metadata(path).and_then(|file| file.modified());
                (text, written.ok())
            })
            .map_err(|error| error.kind());
        let path = path.display();
        let mut last = self
            .inner
            .last
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        let seen = match &mut *last {
            Some(seen) if seen.file.as_ref() == file.as_ref().ok() => seen,
            last => {
                let problems: Arc<[String]> = match &file {
                    Ok((text, _)) => problems(text, self.inner.max_wait).into(),
                    Err(kind) => Arc::new([format!("tool-permit cannot read {path} ({kind})")]),
                };
                if problems.is_empty() {
                    let settle = humantime::format_duration(self.inner.settle);
                    info!(%path, %settle, "the gateway config passes its check: messages pass after the wait");
                } else {
                    warn!(%path, ?problems, "the gateway config fails its check: tool-permit refuses every message");
                }
                last.insert(Seen {
                    file: file.ok(),
                    problems,
                    since: Instant::now(),
                })
            }
        };
        if !seen.problems.is_empty() {
            return State::Fails(seen.problems.clone());
        }
        match self.inner.settle.checked_sub(seen.since.elapsed()) {
            Some(left) if !left.is_zero() => State::Settling(left),
            _ => State::Passes,
        }
    }

    /// What is wrong now, for the owner. An empty list means that messages
    /// pass.
    pub fn problems(&self) -> Arc<[String]> {
        match self.state() {
            State::Passes => Arc::new([]),
            State::Settling(left) => Arc::new([format!(
                "the file changed a moment ago, and it passes the check. tool-permit lets \
                 messages through in {} s, when the gateway has loaded it",
                whole_seconds(left)
            )]),
            State::Fails(problems) => problems,
        }
    }
}

/// The time in seconds, rounded up.
fn whole_seconds(time: Duration) -> u64 {
    time.as_secs() + u64::from(time.subsec_nanos() > 0)
}

/// What the gate and the hook tell an agent instead of an answer, if
/// tool-permit watches the gateway config and must refuse every message now.
/// The owner sees the problems in the approval app.
pub(crate) fn refusal(watch: Option<&Watch>) -> Option<String> {
    match watch?.state() {
        State::Passes => None,
        State::Settling(left) => Some(format!(
            "tool-permit refuses every message for a few seconds, because the agentgateway \
             config of this deployment changed a moment ago. Try again in {} s.",
            whole_seconds(left)
        )),
        State::Fails(_) => Some(format!(
            "tool-permit refuses every message, because the agentgateway config of this \
             deployment fails its check. The owner sees why in the approval app. {DO_NOT_RETRY}"
        )),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const DAY_HALF: Duration = Duration::from_secs(12 * 3600);

    fn shipped() -> Value {
        parse(SHIPPED).unwrap()
    }

    /// The problems of the shipped config after `change`.
    fn after(change: impl FnOnce(&mut Value)) -> Vec<String> {
        let mut config = shipped();
        change(&mut config);
        problems(&serde_yaml_ng::to_string(&config).unwrap(), DAY_HALF)
    }

    fn policies(config: &mut Value) -> &mut serde_json::Map<String, Value> {
        config["mcp"]["policies"].as_object_mut().unwrap()
    }

    #[test]
    fn the_shipped_config_passes() {
        assert_eq!(problems(SHIPPED, DAY_HALF), [] as [&str; 0]);
    }

    #[test]
    fn a_deployment_may_have_its_own_keys_tool_servers_addresses_and_numbers() {
        let found = after(|config| {
            let policies = policies(config);
            policies["apiKey"]["keys"] =
                json!([{"keyHash": "sha256:00", "metadata": {"agent": "claude-code"}}]);
            policies["localRateLimit"][0]["maxTokens"] = json!(10);
            policies["localRateLimit"][0]["fillInterval"] = json!("5s");
            policies["extAuthz"]["host"] = json!("127.0.0.1:7301");
            policies["extAuthz"]["policies"]["http"]["requestTimeout"] = json!("13h");
            policies["mcpGuardrails"]["processors"][0]["host"] = json!("127.0.0.1:7301");
            config["config"]["mcp"]["sessionTtl"] = json!("24h");
            config["mcp"]["targets"] = json!([
                {"name": "gmail", "mcp": {"host": "http://gmail:8000/mcp"}},
                {"name": "drive", "mcp": {"host": "http://drive:8000/mcp"}},
            ]);
            config["gateways"]["default"]["port"] = json!(4000);
        });
        assert_eq!(found, [] as [&str; 0]);
    }

    #[test]
    fn a_config_without_the_hook_fails() {
        let found = after(|config| {
            policies(config).remove("mcpGuardrails");
        });
        assert_eq!(found, ["`mcp.policies.mcpGuardrails` is missing"]);
    }

    #[test]
    fn a_config_without_the_gate_fails() {
        let found = after(|config| {
            policies(config).remove("extAuthz");
        });
        assert_eq!(found, ["`mcp.policies.extAuthz` is missing"]);
    }

    #[test]
    fn a_config_that_keeps_the_headers_that_name_the_caller_fails() {
        let found = after(|config| {
            policies(config).remove("requestHeaderModifier");
        });
        assert_eq!(found, ["`mcp.policies.requestHeaderModifier` is missing"]);

        let found = after(|config| {
            let removed = &mut policies(config)["requestHeaderModifier"]["remove"];
            removed.as_array_mut().unwrap().pop();
        });
        assert_eq!(
            found,
            [
                "`mcp.policies.requestHeaderModifier.remove` has 6 entries, and the shipped \
                 config has 7"
            ]
        );
    }

    #[test]
    fn a_hook_that_misses_a_method_fails() {
        let found = after(|config| {
            let methods = &mut policies(config)["mcpGuardrails"]["processors"][0]["methods"];
            methods.as_object_mut().unwrap().remove("prompts/get");
        });
        assert_eq!(
            found,
            [r#"`mcp.policies.mcpGuardrails.processors[0].methods."prompts/get"` is missing"#]
        );
    }

    #[test]
    fn a_gate_or_a_hook_that_fails_open_fails() {
        let found = after(|config| {
            let policies = policies(config);
            policies["extAuthz"]["failureMode"] = json!("allow");
            policies["mcpGuardrails"]["processors"][0]["failureMode"] = json!("failOpen");
        });
        assert_eq!(
            found,
            [
                "`mcp.policies.extAuthz.failureMode` differs from the shipped config, which has \
                 \"deny\"",
                "`mcp.policies.mcpGuardrails.processors[0].failureMode` differs from the shipped \
                 config, which has \"failClosed\"",
            ]
        );
    }

    #[test]
    fn a_setting_that_the_shipped_config_does_not_have_fails() {
        // A cached answer of the gate would let a message through without
        // the gate.
        let found = after(|config| {
            policies(config)["extAuthz"]["cache"] = json!({"ttl": "1m"});
            policies(config).insert("cors".into(), json!({"allowOrigins": ["*"]}));
        });
        assert_eq!(
            found,
            [
                "`mcp.policies.extAuthz.cache` is not in the shipped config",
                "`mcp.policies.cors` is not in the shipped config",
            ]
        );
    }

    #[test]
    fn a_gate_that_does_not_get_the_whole_message_fails() {
        let found = after(|config| {
            policies(config)["extAuthz"]["includeRequestBody"]["maxRequestBytes"] = json!(1024);
        });
        assert_eq!(
            found,
            [
                "`mcp.policies.extAuthz.includeRequestBody.maxRequestBytes` differs from the \
                 shipped config, which has 2097152"
            ]
        );
    }

    #[test]
    fn a_timeout_must_outlast_the_maximum_wait() {
        let found = after(|config| {
            policies(config)["extAuthz"]["policies"]["http"]["requestTimeout"] = json!("12h");
            let hook = &mut policies(config)["mcpGuardrails"]["processors"][0];
            hook["policies"].as_object_mut().unwrap().remove("http");
            config["config"]["mcp"]["sessionTtl"] = json!("soon");
        });
        assert_eq!(
            found,
            [
                "`config.mcp.sessionTtl` must be a time longer than the maximum wait (12h)",
                "`mcp.policies.extAuthz.policies.http.requestTimeout` must be a time longer than \
                 the maximum wait (12h)",
                "`mcp.policies.mcpGuardrails.processors[0].policies.http.requestTimeout` must be \
                 a time longer than the maximum wait (12h)",
                "`mcp.policies.mcpGuardrails.processors[0].policies.http` is missing",
            ]
        );
        // The shipped timeouts are for the default maximum wait.
        let longer = problems(SHIPPED, Duration::from_secs(24 * 3600));
        assert_eq!(longer.len(), 3, "{longer:?}");
    }

    #[test]
    fn a_service_without_an_address_fails() {
        let found = after(|config| {
            let gate = policies(config)["extAuthz"].as_object_mut().unwrap();
            gate.remove("host");
        });
        assert_eq!(
            found,
            ["`mcp.policies.extAuthz.host` is missing: it must be the address of tool-permit"]
        );
    }

    #[test]
    fn a_second_processor_fails() {
        let found = after(|config| {
            let processors = &mut policies(config)["mcpGuardrails"]["processors"];
            let copy = processors[0].clone();
            processors.as_array_mut().unwrap().push(copy);
        });
        assert_eq!(
            found,
            [
                "`mcp.policies.mcpGuardrails.processors` has 2 entries, and the shipped config \
                 has 1"
            ]
        );
    }

    #[test]
    fn a_file_that_is_not_a_config_fails() {
        for not_yaml in ["mcp: [unclosed", ""] {
            let found = problems(not_yaml, DAY_HALF);
            assert_eq!(found.len(), 1, "{found:?}");
            assert!(
                found[0].starts_with("it is not YAML that tool-permit can read"),
                "{found:?}"
            );
        }
        assert_eq!(problems("- a list", DAY_HALF), ["it is not a YAML mapping"]);
        assert_eq!(
            problems("mcp:\n  targets: []\n", DAY_HALF),
            [
                "`config.mcp.sessionTtl` must be a time longer than the maximum wait (12h)",
                "`mcp.policies` is missing, so the gateway sends nothing to tool-permit",
            ]
        );
        // A key that is written twice: which one would the gateway use?
        let twice = SHIPPED.replace("\n  policies:\n", "\n  policies: {}\n  policies:\n");
        assert_ne!(twice, SHIPPED);
        let found = problems(&twice, DAY_HALF);
        assert_eq!(found.len(), 1, "{found:?}");
        assert!(
            found[0].starts_with("it has the same key twice in one mapping (line "),
            "{found:?}"
        );
    }

    #[test]
    fn a_problem_never_repeats_a_value_of_the_checked_file() {
        let secret = "hunter2-secret";
        let found = after(|config| {
            let policies = policies(config);
            policies["extAuthz"]["failureMode"] = json!(secret);
            policies["extAuthz"]["protocol"] = json!(secret);
            policies["extAuthz"]["host"] = json!(secret);
            policies["apiKey"]["keys"] = json!([{"key": secret}]);
            policies["apiKey"]["mode"] = json!([secret]);
            policies["requestHeaderModifier"]["remove"][0] = json!(secret);
            policies.insert("cors".into(), json!(secret));
            config["config"]["mcp"]["sessionTtl"] = json!(secret);
        });
        assert_eq!(found.len(), 6, "{found:?}");
        for problem in found {
            assert!(!problem.contains(secret), "{problem}");
        }
    }

    #[test]
    fn the_watch_follows_the_file() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("config.yaml");
        let watch = Watch::with_settle(&path, DAY_HALF, Duration::ZERO);

        // No file yet.
        let missing = watch.problems();
        assert_eq!(missing.len(), 1);
        assert!(
            missing[0].starts_with("tool-permit cannot read "),
            "{missing:?}"
        );

        std::fs::write(&path, SHIPPED).unwrap();
        assert!(watch.problems().is_empty());

        // An edit that loses the hook block, then one that puts it back.
        let mut config = shipped();
        policies(&mut config).remove("mcpGuardrails");
        std::fs::write(&path, serde_yaml_ng::to_string(&config).unwrap()).unwrap();
        assert_eq!(
            *watch.problems(),
            ["`mcp.policies.mcpGuardrails` is missing".to_owned()]
        );
        std::fs::write(&path, SHIPPED).unwrap();
        assert!(watch.problems().is_empty());

        std::fs::remove_file(&path).unwrap();
        assert_eq!(watch.problems().len(), 1);
    }

    #[test]
    fn after_each_change_the_watch_waits_before_messages_pass() {
        // The gateway loads a changed file a moment after tool-permit can
        // read it. Until then it can still run a config without the hook.
        let settle = Duration::from_millis(400);
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("config.yaml");
        let watch = Watch::with_settle(&path, DAY_HALF, settle);
        let mut without_hook = shipped();
        policies(&mut without_hook).remove("mcpGuardrails");
        let without_hook = serde_yaml_ng::to_string(&without_hook).unwrap();
        let settles = |watch: &Watch| {
            assert!(matches!(watch.state(), State::Settling(left) if left <= settle));
            let waiting = watch.problems();
            assert!(waiting[0].contains("changed a moment ago"), "{waiting:?}");
            assert!(refusal(Some(watch)).unwrap().contains("Try again in 1 s."));
            std::thread::sleep(settle);
            assert!(matches!(watch.state(), State::Passes));
            assert!(watch.problems().is_empty());
            assert_eq!(refusal(Some(watch)), None);
        };

        // The first look at a file that passes: tool-permit has just started.
        std::fs::write(&path, SHIPPED).unwrap();
        settles(&watch);

        // A file that fails does so at once, and for as long as it is there.
        std::fs::write(&path, &without_hook).unwrap();
        assert!(matches!(watch.state(), State::Fails(_)));
        std::thread::sleep(settle);
        assert!(matches!(watch.state(), State::Fails(_)));
        assert!(refusal(Some(&watch)).unwrap().contains("fails its check"));

        // The repair.
        std::fs::write(&path, SHIPPED).unwrap();
        settles(&watch);

        // The same text, written again: the file may have failed in between.
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(&path, SHIPPED).unwrap();
        settles(&watch);

        // Another file that passes.
        std::fs::write(&path, SHIPPED.replace("maxTokens: 120", "maxTokens: 60")).unwrap();
        settles(&watch);

        // No watch, no refusal.
        assert_eq!(refusal(None), None);
    }
}
