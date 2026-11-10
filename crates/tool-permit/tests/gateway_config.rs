//! The end-to-end tests run agentgateway with `tests/fixtures/agentgateway.yaml`.
//! These tests check that it has the same policies as the shipped config,
//! `deploy/agentgateway/config.yaml`, so that the end-to-end tests test the
//! shipped settings. Without the `extAuthz` policy, agentgateway would send
//! nothing to the gate, and nothing else would notice.

use serde_json::{Value, json};

const SHIPPED: &str = include_str!("../../../deploy/agentgateway/config.yaml");
const FIXTURE: &str = include_str!("fixtures/agentgateway.yaml");

fn parse(text: &str) -> Value {
    // The fixture has placeholders for ports, which the tests fill in.
    let text = text
        .replace("{GATEWAY_PORT}", "1")
        .replace("{HOOK_PORT}", "2")
        .replace("{UPSTREAM_PORT}", "3");
    serde_yaml_ng::from_str(&text).unwrap()
}

/// The `mcp.policies` of a config, without what may differ between the
/// shipped config and the tests: the agent keys, the addresses of
/// tool-permit, the timeouts (which follow the maximum wait), and the rate
/// limit (which the tests add only where they test it).
fn comparable_policies(config: &Value) -> Value {
    let mut policies = config["mcp"]["policies"].clone();
    let map = policies.as_object_mut().unwrap();
    map.remove("localRateLimit");
    map["apiKey"].as_object_mut().unwrap().remove("keys");
    let ext_authz = map["extAuthz"].as_object_mut().unwrap();
    ext_authz.remove("host");
    ext_authz["policies"]["http"]
        .as_object_mut()
        .unwrap()
        .remove("requestTimeout");
    for processor in map["mcpGuardrails"]["processors"].as_array_mut().unwrap() {
        let processor = processor.as_object_mut().unwrap();
        processor.remove("host");
        processor["policies"]["http"]
            .as_object_mut()
            .unwrap()
            .remove("requestTimeout");
    }
    policies
}

#[test]
fn the_tests_use_the_shipped_policies() {
    let shipped = comparable_policies(&parse(SHIPPED));
    let fixture = comparable_policies(&parse(FIXTURE));
    assert_eq!(
        shipped, fixture,
        "deploy/agentgateway/config.yaml and tests/fixtures/agentgateway.yaml must have the same mcp.policies"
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
