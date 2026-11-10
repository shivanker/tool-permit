//! The method policy: for each kind of MCP message, whether tool-permit
//! lets it through (`allow`), holds it for the owner (`ask`), or refuses it
//! (`deny`).
//!
//! A message has a key. For a request or a notification, the key is its
//! method name, for example `tasks/update`. Messages that have no method get
//! a key that starts with `:`, for example `:reply`. No MCP method starts
//! with `:`, so such a key cannot collide with one. [`crate::gate`] works out
//! the key of each message and asks the policy for the outcome.
//!
//! The built-in rules give the default for every key. The owner can change
//! them in a TOML file on the gateway host, for all agents or for one agent:
//!
//! ```toml
//! [defaults]
//! "tasks/get" = "ask"
//! "tasks/*" = "deny"
//!
//! [agents.builder-vm-claude]
//! "tools/list" = "allow"
//! ```
//!
//! A rule key is an exact key, a prefix such as `tasks/*`, or `*` for
//! everything. The first rule that matches wins, in this order: the agent's
//! exact key, the agent's prefix, the agent's `*`, then the same three
//! from `[defaults]`, then the built-in rules. An agent that has no name gets
//! no agent rules.

use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::path::Path;

use anyhow::{Context, bail};
use serde::Deserialize;

/// What tool-permit does with a message. The variants are in order from the
/// most permissive to the strictest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Outcome {
    /// Let the message through. A built-in rule records nothing, because
    /// it allows only protocol chatter; a rule in the policy file records
    /// the message, with the rule.
    Allow,
    /// Hold the message until the owner approves it.
    Ask,
    /// Refuse the message.
    Deny,
}

impl Outcome {
    /// The outcome as one word, as the policy file spells it.
    pub fn name(self) -> &'static str {
        match self {
            Outcome::Allow => "allow",
            Outcome::Ask => "ask",
            Outcome::Deny => "deny",
        }
    }

    /// The stricter of two outcomes: `deny`, then `ask`, then `allow`.
    pub fn strictest(self, other: Outcome) -> Outcome {
        self.max(other)
    }
}

/// The requests that agentgateway's hook holds before they run. The hook
/// applies the policy to these, so the gate leaves their outcome to the hook,
/// and checks only their extras.
///
/// The `methods` of the processor in the gateway config must list the same
/// methods, each as `full`: the hook sees the request and its result.
pub const HOOK_METHODS: [&str; 3] = ["tools/call", "resources/read", "prompts/get"];

/// The keys that are not MCP methods.
pub mod key {
    /// An HTTP GET: the agent opens a stream for server messages.
    pub const STREAM: &str = ":stream";
    /// An HTTP DELETE: the agent closes its MCP session.
    pub const CLOSE_SESSION: &str = ":close-session";
    /// A JSON-RPC result or error that has no method: the agent answers a
    /// question of the tool server.
    pub const REPLY: &str = ":reply";
    /// An `initialize` request on a session that already exists.
    pub const REPEAT_INITIALIZE: &str = ":repeat-initialize";
    /// A `_meta` key that tool-permit does not know.
    pub const UNKNOWN_META: &str = ":unknown-meta";
    /// An HTTP header that tool-permit does not know.
    pub const UNKNOWN_HEADER: &str = ":unknown-header";
}

/// All keys that start with `:`. The policy file accepts no others.
const SPECIAL_KEYS: [&str; 6] = [
    key::STREAM,
    key::CLOSE_SESSION,
    key::REPLY,
    key::REPEAT_INITIALIZE,
    key::UNKNOWN_META,
    key::UNKNOWN_HEADER,
];

/// The built-in rules.
const BUILT_IN: &[(&str, Outcome)] = &[
    // Held by the hook.
    ("tools/call", Outcome::Ask),
    ("resources/read", Outcome::Ask),
    ("prompts/get", Outcome::Ask),
    // Requests that change something or send data to the tool server.
    ("tasks/update", Outcome::Ask),
    ("tasks/cancel", Outcome::Ask),
    ("completion/complete", Outcome::Ask),
    ("resources/subscribe", Outcome::Ask),
    ("resources/unsubscribe", Outcome::Ask),
    ("logging/setLevel", Outcome::Ask),
    ("subscriptions/listen", Outcome::Ask),
    ("notifications/progress", Outcome::Ask),
    // Protocol chatter and reads of what exists.
    ("tasks/get", Outcome::Allow),
    ("initialize", Outcome::Allow),
    ("ping", Outcome::Allow),
    ("server/discover", Outcome::Allow),
    ("tools/list", Outcome::Allow),
    ("resources/list", Outcome::Allow),
    ("resources/templates/list", Outcome::Allow),
    ("prompts/list", Outcome::Allow),
    ("notifications/initialized", Outcome::Allow),
    ("notifications/cancelled", Outcome::Allow),
    ("notifications/roots/list_changed", Outcome::Allow),
    (key::STREAM, Outcome::Allow),
    (key::CLOSE_SESSION, Outcome::Allow),
    // Messages that are unusual.
    (key::REPLY, Outcome::Ask),
    // Approving it would move the calls still waiting in the session to a
    // new connection to the tool server. Real clients do not send it.
    (key::REPEAT_INITIALIZE, Outcome::Deny),
    (key::UNKNOWN_META, Outcome::Ask),
    (key::UNKNOWN_HEADER, Outcome::Ask),
];

/// The built-in rule for a key that is not in [`BUILT_IN`]: other
/// notifications are held, and everything else is refused.
fn built_in_fallback(key: &str) -> (&'static str, Outcome) {
    if key.starts_with("notifications/") {
        ("notifications/*", Outcome::Ask)
    } else {
        ("*", Outcome::Deny)
    }
}

/// The result of a lookup: the outcome, and the rule that gave it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Verdict {
    pub outcome: Outcome,
    /// The rule as text, in the form of the policy file, for example
    /// `agents.builder-vm-claude."tools/call" = "allow"`. For a built-in rule
    /// it starts with `built-in`.
    pub rule: String,
}

/// The method policy. See the module documentation.
#[derive(Clone, Debug, Default)]
pub struct Policy {
    defaults: Rules,
    agents: HashMap<String, Rules>,
}

/// The rules of one table in the policy file.
#[derive(Clone, Debug, Default)]
struct Rules {
    exact: HashMap<String, Outcome>,
    /// For a rule `tasks/*`, the prefix `tasks/`.
    prefixes: Vec<(String, Outcome)>,
    /// The rule `*`.
    any: Option<Outcome>,
}

impl Rules {
    fn new(table: BTreeMap<String, Outcome>) -> anyhow::Result<Self> {
        let mut rules = Rules::default();
        for (key, outcome) in table {
            if key == "*" {
                rules.any = Some(outcome);
            } else if let Some(prefix) = key.strip_suffix('*') {
                if !prefix.ends_with('/') || prefix.contains('*') {
                    bail!(
                        "the key {key:?} is not valid: a pattern is `*` or a prefix such as `tasks/*`"
                    );
                }
                rules.prefixes.push((prefix.to_owned(), outcome));
            } else {
                check_key(&key)?;
                rules.exact.insert(key, outcome);
            }
        }
        // The longest prefix is the most specific, so it goes first.
        rules
            .prefixes
            .sort_by_key(|(prefix, _)| std::cmp::Reverse(prefix.len()));
        Ok(rules)
    }

    /// The first matching rule: the exact key, then the longest prefix, then
    /// `*`. Returns the rule's key as the file spells it.
    fn find(&self, key: &str) -> Option<(String, Outcome)> {
        if let Some(outcome) = self.exact.get(key) {
            return Some((key.to_owned(), *outcome));
        }
        for (prefix, outcome) in &self.prefixes {
            if key.starts_with(prefix.as_str()) {
                return Some((format!("{prefix}*"), *outcome));
            }
        }
        self.any.map(|outcome| ("*".to_owned(), outcome))
    }
}

/// Refuses an exact key that cannot be a method name or one of ours. A typo
/// in a key would otherwise silently do nothing.
fn check_key(key: &str) -> anyhow::Result<()> {
    if key.starts_with(':') {
        if !SPECIAL_KEYS.contains(&key) {
            bail!(
                "the key {key:?} is not valid; the keys that start with `:` are {}",
                SPECIAL_KEYS.join(", ")
            );
        }
    } else if key.is_empty()
        || key.contains(|c: char| c == '*' || c.is_whitespace() || c.is_control())
    {
        bail!("the key {key:?} is not a valid method name");
    }
    Ok(())
}

/// The policy file, as TOML.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    #[serde(default)]
    defaults: BTreeMap<String, Outcome>,
    #[serde(default)]
    agents: BTreeMap<String, BTreeMap<String, Outcome>>,
}

impl Policy {
    /// The built-in rules only, as when there is no policy file.
    pub fn built_in() -> Self {
        Self::default()
    }

    /// Reads the policy file at `path`. An error means that tool-permit must
    /// not start: a policy that cannot be read cannot be enforced.
    pub fn load(path: &Path) -> anyhow::Result<Self> {
        let text = std::fs::read_to_string(path)
            .with_context(|| format!("cannot read the policy file {}", path.display()))?;
        Self::parse(&text)
            .with_context(|| format!("the policy file {} is not valid", path.display()))
    }

    /// Reads a policy from TOML text.
    pub fn parse(text: &str) -> anyhow::Result<Self> {
        let file: File = toml::from_str(text)?;
        let defaults = Rules::new(file.defaults).context("in [defaults]")?;
        let mut agents = HashMap::new();
        for (agent, table) in file.agents {
            let rules = Rules::new(table).with_context(|| format!("in [agents.{agent}]"))?;
            agents.insert(agent, rules);
        }
        Ok(Self { defaults, agents })
    }

    /// The number of rules in the policy file.
    pub fn rule_count(&self) -> usize {
        let count = |rules: &Rules| {
            rules.exact.len() + rules.prefixes.len() + usize::from(rules.any.is_some())
        };
        count(&self.defaults) + self.agents.values().map(count).sum::<usize>()
    }

    /// The outcome for a message with this key from this agent, and the rule
    /// that gave it. Always finds a rule: the built-in rules cover every key.
    pub fn decide(&self, agent: Option<&str>, key: &str) -> Verdict {
        if let Some(agent) = agent
            && let Some(rules) = self.agents.get(agent)
            && let Some((found, outcome)) = rules.find(key)
        {
            let table = format!("agents.{}", toml_key(agent));
            return Verdict::new(&table, &found, outcome);
        }
        if let Some((found, outcome)) = self.defaults.find(key) {
            return Verdict::new("defaults", &found, outcome);
        }
        let (found, outcome) = match BUILT_IN.iter().find(|(built_in, _)| *built_in == key) {
            Some((_, outcome)) => (key, *outcome),
            None => built_in_fallback(key),
        };
        Verdict::new("built-in", found, outcome)
    }
}

impl Verdict {
    fn new(table: &str, key: &str, outcome: Outcome) -> Self {
        Self {
            outcome,
            rule: format!("{table}.{} = {:?}", toml_string(key), outcome.name()),
        }
    }

    /// Whether a built-in rule gave the outcome, not the policy file.
    pub fn is_built_in(&self) -> bool {
        self.rule.starts_with("built-in.")
    }
}

impl fmt::Display for Verdict {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.rule)
    }
}

/// A TOML string with quotes, for example `"tools/call"`.
fn toml_string(text: &str) -> String {
    toml::Value::String(text.to_owned()).to_string()
}

/// A TOML key: bare if it can be, otherwise quoted.
fn toml_key(text: &str) -> String {
    let bare = !text.is_empty()
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if bare {
        text.to_owned()
    } else {
        toml_string(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn outcome(policy: &Policy, agent: Option<&str>, key: &str) -> Outcome {
        policy.decide(agent, key).outcome
    }

    #[test]
    fn the_policy_file_of_a_new_deployment_is_valid() {
        Policy::parse(include_str!("../../../deploy/policy.toml")).unwrap();
    }

    #[test]
    fn the_built_in_rules_match_the_design() {
        let policy = Policy::built_in();
        let table = [
            (Outcome::Ask, "tools/call"),
            (Outcome::Ask, "resources/read"),
            (Outcome::Ask, "prompts/get"),
            (Outcome::Ask, "tasks/update"),
            (Outcome::Ask, "tasks/cancel"),
            (Outcome::Ask, "completion/complete"),
            (Outcome::Ask, "resources/subscribe"),
            (Outcome::Ask, "resources/unsubscribe"),
            (Outcome::Ask, "logging/setLevel"),
            (Outcome::Ask, "subscriptions/listen"),
            (Outcome::Ask, "notifications/progress"),
            (Outcome::Allow, "tasks/get"),
            (Outcome::Allow, "initialize"),
            (Outcome::Allow, "ping"),
            (Outcome::Allow, "server/discover"),
            (Outcome::Allow, "tools/list"),
            (Outcome::Allow, "resources/list"),
            (Outcome::Allow, "resources/templates/list"),
            (Outcome::Allow, "prompts/list"),
            (Outcome::Allow, "notifications/initialized"),
            (Outcome::Allow, "notifications/cancelled"),
            (Outcome::Allow, "notifications/roots/list_changed"),
            (Outcome::Allow, ":stream"),
            (Outcome::Allow, ":close-session"),
            (Outcome::Ask, ":reply"),
            (Outcome::Deny, ":repeat-initialize"),
            (Outcome::Ask, ":unknown-meta"),
            (Outcome::Ask, ":unknown-header"),
            // Other notifications are held.
            (Outcome::Ask, "notifications/acme/anything"),
            // Any other request method is refused, and so is any key that
            // tool-permit does not know.
            (Outcome::Deny, "foo/bar"),
            (Outcome::Deny, "tasks/list"),
            (Outcome::Deny, ":something-new"),
            (Outcome::Deny, ""),
        ];
        for (expected, key) in table {
            assert_eq!(outcome(&policy, None, key), expected, "{key}");
            assert_eq!(outcome(&policy, Some("any-agent"), key), expected, "{key}");
        }
    }

    #[test]
    fn a_verdict_names_its_rule() {
        let policy = Policy::built_in();
        let rule = |key| policy.decide(None, key).rule;
        assert_eq!(rule("tools/list"), r#"built-in."tools/list" = "allow""#);
        assert_eq!(
            rule("notifications/acme/x"),
            r#"built-in."notifications/*" = "ask""#
        );
        assert_eq!(rule("foo/bar"), r#"built-in."*" = "deny""#);

        let policy = Policy::parse(
            r#"
            [defaults]
            "tasks/*" = "deny"
            [agents.builder-vm-claude]
            "tools/call" = "allow"
            [agents."odd name"]
            "*" = "deny"
            "#,
        )
        .unwrap();
        let rule = |agent, key| policy.decide(Some(agent), key).rule;
        assert_eq!(
            rule("builder-vm-claude", "tools/call"),
            r#"agents.builder-vm-claude."tools/call" = "allow""#
        );
        assert_eq!(rule("other", "tasks/get"), r#"defaults."tasks/*" = "deny""#);
        assert_eq!(
            rule("odd name", "ping"),
            r#"agents."odd name"."*" = "deny""#
        );
    }

    #[test]
    fn a_policy_file_changes_a_row_for_all_agents() {
        let policy = Policy::parse(
            r#"
            [defaults]
            "tasks/get" = "ask"
            "tasks/*" = "deny"
            "ping" = "deny"
            "#,
        )
        .unwrap();
        // The exact key beats the prefix.
        assert_eq!(outcome(&policy, None, "tasks/get"), Outcome::Ask);
        assert_eq!(outcome(&policy, None, "tasks/update"), Outcome::Deny);
        assert_eq!(outcome(&policy, Some("a"), "ping"), Outcome::Deny);
        // A key without a rule keeps its built-in outcome.
        assert_eq!(outcome(&policy, None, "tools/list"), Outcome::Allow);
    }

    #[test]
    fn an_agent_rule_beats_a_default_rule_for_that_agent_only() {
        let policy = Policy::parse(
            r#"
            [defaults]
            "tools/list" = "ask"

            [agents.builder-vm-claude]
            "tools/list" = "allow"
            "#,
        )
        .unwrap();
        assert_eq!(
            outcome(&policy, Some("builder-vm-claude"), "tools/list"),
            Outcome::Allow
        );
        assert_eq!(outcome(&policy, Some("other"), "tools/list"), Outcome::Ask);
        assert_eq!(outcome(&policy, None, "tools/list"), Outcome::Ask);
    }

    #[test]
    fn the_first_match_wins_in_the_documented_order() {
        let policy = Policy::parse(
            r#"
            [defaults]
            "*" = "deny"
            "tasks/*" = "ask"
            "tasks/get" = "allow"

            [agents.a]
            "*" = "ask"
            "tasks/*" = "deny"
            "tasks/get" = "allow"
            "#,
        )
        .unwrap();
        // agent exact, then agent prefix, then agent `*`.
        assert_eq!(outcome(&policy, Some("a"), "tasks/get"), Outcome::Allow);
        assert_eq!(outcome(&policy, Some("a"), "tasks/cancel"), Outcome::Deny);
        assert_eq!(outcome(&policy, Some("a"), "ping"), Outcome::Ask);
        // An agent with other rules, or none, gets the defaults.
        assert_eq!(outcome(&policy, Some("b"), "tasks/get"), Outcome::Allow);
        assert_eq!(outcome(&policy, Some("b"), "tasks/cancel"), Outcome::Ask);
        assert_eq!(outcome(&policy, None, "ping"), Outcome::Deny);
        // A `*` in the defaults beats the built-in rules.
        assert_eq!(outcome(&policy, None, "tools/list"), Outcome::Deny);
    }

    #[test]
    fn the_longest_prefix_wins() {
        let policy = Policy::parse(
            r#"
            [defaults]
            "notifications/*" = "allow"
            "notifications/acme/*" = "deny"
            "#,
        )
        .unwrap();
        assert_eq!(outcome(&policy, None, "notifications/x"), Outcome::Allow);
        assert_eq!(
            outcome(&policy, None, "notifications/acme/x"),
            Outcome::Deny
        );
    }

    #[test]
    fn an_agent_without_a_name_gets_no_agent_rules() {
        let policy = Policy::parse("[agents.\"\"]\n\"ping\" = \"deny\"").unwrap();
        assert_eq!(outcome(&policy, None, "ping"), Outcome::Allow);
    }

    #[test]
    fn a_file_with_a_mistake_is_refused() {
        let bad = [
            ("an unknown outcome", "[defaults]\nping = \"maybe\""),
            ("a number as the outcome", "[defaults]\nping = 1"),
            ("an unknown section", "[default]\nping = \"allow\""),
            ("an unknown top-level key", "ping = \"allow\""),
            (
                "an unknown special key",
                "[defaults]\n\":nothing\" = \"allow\"",
            ),
            (
                "a pattern in the middle",
                "[defaults]\n\"a/*/b\" = \"allow\"",
            ),
            (
                "a pattern without a slash",
                "[defaults]\n\"tasks*\" = \"allow\"",
            ),
            ("an empty key", "[defaults]\n\"\" = \"allow\""),
            (
                "a key with a space",
                "[defaults]\n\"tools/ call\" = \"allow\"",
            ),
            ("an agent with a list", "[agents]\na = [\"ping\"]"),
            ("a syntax error", "[defaults\nping = \"allow\""),
        ];
        for (what, text) in bad {
            assert!(Policy::parse(text).is_err(), "{what} was accepted");
        }
    }

    #[test]
    fn an_empty_file_gives_the_built_in_rules() {
        let policy = Policy::parse("").unwrap();
        assert_eq!(policy.rule_count(), 0);
        assert_eq!(outcome(&policy, None, "tools/list"), Outcome::Allow);
        assert_eq!(outcome(&policy, None, "foo/bar"), Outcome::Deny);
    }

    #[test]
    fn loading_reports_the_path() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("policy.toml");
        let error = format!("{:#}", Policy::load(&missing).unwrap_err());
        assert!(error.contains("policy.toml"), "{error}");

        std::fs::write(&missing, "[defaults]\nping = \"maybe\"").unwrap();
        let error = format!("{:#}", Policy::load(&missing).unwrap_err());
        assert!(
            error.contains("policy.toml") && error.contains("maybe"),
            "{error}"
        );

        std::fs::write(&missing, "[defaults]\nping = \"deny\"").unwrap();
        let policy = Policy::load(&missing).unwrap();
        assert_eq!(policy.rule_count(), 1);
        assert_eq!(outcome(&policy, None, "ping"), Outcome::Deny);
    }

    #[test]
    fn the_strictest_outcome_wins() {
        use Outcome::*;
        assert_eq!(Allow.strictest(Allow), Allow);
        assert_eq!(Allow.strictest(Ask), Ask);
        assert_eq!(Ask.strictest(Allow), Ask);
        assert_eq!(Ask.strictest(Deny), Deny);
        assert_eq!(Deny.strictest(Allow), Deny);
    }
}
