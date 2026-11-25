//! The end-to-end tests run agentgateway with `tests/fixtures/agentgateway.yaml`.
//! These tests check that it passes the check that tool-permit runs on the
//! config of a deployment (`src/gateway_config.rs`), so that the end-to-end
//! tests test the shipped policies. Without the `extAuthz` policy,
//! agentgateway would send nothing to the gate, and nothing else would
//! notice. They also pin the settings of the shipped config that the
//! guarantees rest on.

use std::time::Duration;

use serde_json::{Value, json};
use tool_permit::gateway_config::{self, SHIPPED};

const FIXTURE: &str = include_str!("fixtures/agentgateway.yaml");

fn parse(text: &str) -> Value {
    serde_yaml_ng::from_str(text).unwrap()
}

#[test]
fn the_tests_use_the_shipped_policies() {
    // The fixture has placeholders, which the tests fill in. Its timeouts
    // are for the maximum wait of the tests, at most an hour. The tests add
    // a rate limit only where they test it.
    let fixture = FIXTURE
        .replace("{GATEWAY_PORT}", "1")
        .replace("{HOOK_PORT}", "2")
        .replace("{UPSTREAM_PORT}", "3")
        .replace(
            "    # {RATE_LIMIT}",
            "    localRateLimit:\n    - maxTokens: 1\n      tokensPerFill: 1\n      \
             fillInterval: 1s\n      key: apiKey.agent",
        );
    assert_ne!(fixture, FIXTURE.replace("{GATEWAY_PORT}", "1"));
    let hour = Duration::from_secs(3600);
    assert_eq!(
        gateway_config::problems(&fixture, hour),
        [] as [&str; 0],
        "tests/fixtures/agentgateway.yaml must have the mcp.policies of \
         deploy/agentgateway/config.yaml"
    );
}

#[test]
fn the_shipped_config_sends_every_request_to_the_gate_and_fails_closed() {
    let config = parse(SHIPPED);
    let policies = &config["mcp"]["policies"];

    let ext_authz = &policies["extAuthz"];
    assert_eq!(ext_authz["host"], "tool-permit:7301");
    assert_eq!(ext_authz["failureMode"], "deny");
    assert_eq!(
        ext_authz["protocol"]["grpc"]["metadata"]["tool-permit"],
        r#"{"agent": apiKey.agent}"#
    );
    assert_eq!(
        ext_authz["includeRequestBody"],
        json!({"maxRequestBytes": 2_097_152, "packAsBytes": true})
    );
    // A cached answer would let a message through without the gate.
    assert!(ext_authz.get("cache").is_none(), "{ext_authz}");

    let processors = policies["mcpGuardrails"]["processors"].as_array().unwrap();
    assert_eq!(processors.len(), 1);
    let hook = &processors[0];
    assert_eq!(hook["host"], "tool-permit:7301");
    assert_eq!(hook["failureMode"], "failClosed");
    assert_eq!(
        hook["methods"],
        json!({
            "tools/call": "full",
            "resources/read": "full",
            "prompts/get": "full",
            "tasks/*": "response",
        })
    );

    let api_key = &policies["apiKey"];
    assert_eq!(api_key["mode"], "strict");
    assert_eq!(
        api_key["location"],
        json!({"header": {"name": "authorization", "prefix": "Bearer "}})
    );

    let rate_limit = &policies["localRateLimit"][0];
    assert_eq!(rate_limit["key"], "apiKey.agent");
}

/// Parses a duration like `12h5m`.
fn duration(value: &Value) -> std::time::Duration {
    humantime::parse_duration(value.as_str().unwrap()).unwrap()
}

#[test]
fn the_shipped_timeouts_outlast_the_maximum_wait() {
    // The default maximum wait (TOOL_PERMIT_MAX_WAIT).
    let max_wait = std::time::Duration::from_secs(12 * 3600);
    let config = parse(SHIPPED);
    let policies = &config["mcp"]["policies"];
    let timeouts = [
        (
            "config.mcp.sessionTtl",
            &config["config"]["mcp"]["sessionTtl"],
        ),
        (
            "extAuthz requestTimeout",
            &policies["extAuthz"]["policies"]["http"]["requestTimeout"],
        ),
        (
            "mcpGuardrails requestTimeout",
            &policies["mcpGuardrails"]["processors"][0]["policies"]["http"]["requestTimeout"],
        ),
    ];
    for (name, value) in timeouts {
        assert!(duration(value) > max_wait, "{name} is {value}");
    }
}
